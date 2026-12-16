//! Resolve active chat and history previews from the same provider profile.
//! Never pick a Linux user, a distribution or a conversation by recency.
use super::{limited, valid_id, RECORD_LIMIT};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn guest_path(distro: &str, path: &str) -> Option<PathBuf> {
    if distro.is_empty() || matches!(distro, "." | "..") || distro.contains(['/', '\\', ':', '\0'])
        || !path.starts_with('/') || path.contains(['\\', ':', '\0'])
        || path.split('/').any(|part| matches!(part, "." | ".."))
    {
        return None;
    }
    let bytes = path.as_bytes();
    if path.starts_with("/mnt/") && bytes.get(5).is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(6) == Some(&b'/')
    {
        return Some(format!(r"{}:\{}", (bytes[5] as char).to_ascii_uppercase(), path[7..].replace('/', "\\")).into());
    }
    Some(format!(r"\\wsl.localhost\{}{}", distro, path.replace('/', "\\")).into())
}

/// Query only the selected distro's login environment, once per cache period.
/// The paths then use ordinary file I/O, including the per-message polling path.
fn wsl_root(cli: &str, distro: Option<&str>) -> Option<PathBuf> {
    type Roots = HashMap<String, (Instant, [PathBuf; 3])>;
    static ROOTS: OnceLock<Mutex<Roots>> = OnceLock::new();
    let roots = ROOTS.get_or_init(|| Mutex::new(HashMap::new()));
    let key = distro.unwrap_or("").trim();
    if !key.is_empty() { guest_path(key, "/")?; }
    let index = match cli { "codex" => 0, "claude" => 1, "agy" => 2, _ => return None };
    if let Some((at, cached)) = roots.lock().ok()?.get(key) {
        if at.elapsed() < Duration::from_secs(120) { return Some(cached[index].clone()); }
    }
    // A login script can print its own banners. The sentinel and NUL fields
    // ensure spaces in paths survive and those banners cannot become paths.
    let script = r#"printf '\0MADE_PROFILE\0%s\0%s\0%s\0%s\0' "$WSL_DISTRO_NAME" "${CODEX_HOME:-$HOME/.codex}" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "$HOME/.gemini/antigravity-cli""#;
    let output = crate::wsl_command_in((!key.is_empty()).then_some(key))
        .args(["--exec", "bash", "-lic", script]).output().ok()?;
    if !output.status.success() { return None; }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut fields = text.rsplit_once("\0MADE_PROFILE\0")?.1.split('\0');
    let actual = fields.next()?;
    if !key.is_empty() && !actual.eq_ignore_ascii_case(key) { return None; }
    let paths = [
        guest_path(actual, fields.next()?)?,
        guest_path(actual, fields.next()?)?,
        guest_path(actual, fields.next()?)?,
    ];
    let root = paths[index].clone();
    roots.lock().ok()?.insert(key.to_owned(), (Instant::now(), paths));
    Some(root)
}

pub(crate) fn session_root(cli: &str, backend: &str, distro: Option<&str>) -> Option<PathBuf> {
    let home = match backend {
        "wsl" => return wsl_root(cli, distro),
        "windows" => std::env::var_os("USERPROFILE")?,
        "native" => std::env::var_os("HOME")?,
        _ => return None,
    };
    let (variable, fallback) = match cli {
        "codex" => ("CODEX_HOME", ".codex"),
        "claude" => ("CLAUDE_CONFIG_DIR", ".claude"),
        "agy" => return Some(PathBuf::from(home).join(".gemini/antigravity-cli")),
        _ => return None,
    };
    Some(std::env::var_os(variable).map(PathBuf::from).filter(|p| p.is_absolute())
        .unwrap_or_else(|| PathBuf::from(home).join(fallback)))
}

pub(super) fn valid_target(cli: &str, backend: &str, project: &str, distro: Option<&str>) -> bool {
    matches!(cli, "claude" | "codex" | "agy")
        && matches!(backend, "wsl" | "windows" | "native")
        && !distro.is_some_and(|d| d.contains(['/', '\\', ':', '\0']) || matches!(d, "." | ".."))
        && !matches!(project, "." | "..") && !project.contains('\0') && project.len() <= 32768
}

fn codex_path(root: &Path, id: &str, project: &str) -> Option<PathBuf> {
    let dir = root.join("sessions");
    let suffix = format!("-{id}.jsonl");
    let matches = |p: &Path| {
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else { return false };
        if !name.starts_with("rollout-") || !name.ends_with(&suffix) { return false; }
        let Ok(file) = File::open(p) else { return false };
        let mut first = String::new();
        BufReader::new(file).take(RECORD_LIMIT).read_line(&mut first).is_ok()
            && crate::codex_rollout_matches(&first, id, project)
    };
    // A WSL row contains a Linux path. Rebase only the relative suffix
    // under this profile's sessions tree, never open an arbitrary DB path.
    if let Ok(db) = Connection::open_with_flags(root.join("state_5.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY) {
        let _ = db.busy_timeout(Duration::from_millis(100));
        if let Ok(path) = db.query_row("SELECT rollout_path FROM threads WHERE id=?1", [id], |r| r.get::<_, String>(0)) {
            let path = path.replace('\\', "/");
            if let Some((_, relative)) = path.rsplit_once("/sessions/") {
                if Path::new(relative).components().all(|c| matches!(c, Component::Normal(_))) {
                    let file = dir.join(relative);
                    if matches(&file) { return Some(file); }
                }
            }
        }
    }
    // SQLite over a WSL share can be unavailable while the CLI holds a WAL.
    // The creation timestamp in a v7 UUID identifies the UTC date +/- a day.
    if id.as_bytes()[14] == b'7' {
        let ms = u64::from_str_radix(&id[..13].replace('-', ""), 16).ok()?;
        for t in [ms, ms.saturating_sub(86400000), ms + 86400000] {
            let date = crate::iso8601_utc(t);
            let folder = dir.join(date[..10].replace('-', "/"));
            if let Ok(entries) = fs::read_dir(folder) {
                if let Some(hit) = entries.flatten().map(|e| e.path()).find(|p| matches(p)) {
                    return Some(hit);
                }
            }
        }
    }
    None
}

pub(crate) fn claude_project_dir(root: &Path, project: &str, id: Option<&str>) -> Option<PathBuf> {
    if project.is_empty() || id.is_some_and(|s| !valid_id(s)) { return None; }
    let normalized = project.replace('\\', "/");
    let encoded = normalized.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect::<String>();
    let legacy = normalized.replace(['/', ':'], "-");
    let projects = root.join("projects");
    for name in [&encoded, &legacy] {
        for slug in [name.as_str(), name.trim_start_matches('-')] {
            if slug.is_empty() || matches!(slug, "." | "..") { continue; }
            let dir = projects.join(slug);
            if let Some(id) = id {
                if dir.join(format!("{id}.jsonl")).is_file() { return Some(dir); }
            } else if dir.is_dir() { return Some(dir); }
        }
    }
    None
}

fn claude_path(root: &Path, project: &str, id: &str) -> Option<PathBuf> {
    Some(claude_project_dir(root, project, Some(id))?.join(format!("{id}.jsonl")))
}

fn agy_path(root: &Path, id: &str) -> Option<PathBuf> {
    let mut empty = None;
    for profile in [root.to_owned(), root.parent()?.join("antigravity")] {
        let dir = profile.join("brain").join(id).join(".system_generated/logs");
        for name in ["transcript_full.jsonl", "transcript.jsonl"] {
            let path = dir.join(name);
            if let Ok(meta) = path.metadata() {
                if meta.is_file() {
                    if meta.len() != 0 { return Some(path); }
                    empty = Some(path);
                }
            }
        }
    }
    empty
}

pub(super) fn locate(cli: &str, root: &Path, project: &str, id: &str) -> Option<PathBuf> {
    type Cache = HashMap<(PathBuf, String, String, String), (Instant, Option<PathBuf>)>;
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    if !valid_id(id) { return None; }
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let key = (root.to_owned(), cli.to_owned(), project.to_owned(), id.to_owned());
    if let Some((at, path)) = cache.lock().ok()?.get(&key).cloned() {
        let ttl = if path.is_some() { 60 } else { 3 };
        if at.elapsed() < Duration::from_secs(ttl) && path.as_ref().is_none_or(|p| p.is_file()) {
            return path;
        }
    }
    let path = match cli {
        "codex" => codex_path(root, id, project),
        "claude" => claude_path(root, project, id),
        "agy" => agy_path(root, id),
        _ => None,
    };
    if let Ok(mut map) = cache.lock() {
        if map.len() >= 256 { map.clear(); }
        map.insert(key, (Instant::now(), path.clone()));
    }
    path
}

// Read complete records in one pass. A giant tool result must not turn
// opening a history page into an unbounded allocation.
fn scan(
    file: File,
    size: u64,
    mut visit: impl FnMut(&Value, u64, usize),
) -> io::Result<()> {
    let mut reader = BufReader::with_capacity(128 * 1024, file.take(size));
    let mut line = Vec::new();
    let mut offset = 0;
    while offset < size {
        line.clear();
        let n = reader.by_ref().take(RECORD_LIMIT).read_until(b'\n', &mut line)?;
        if n == 0 { break; }
        if line.last() != Some(&b'\n') {
            offset += n as u64 + reader.skip_until(b'\n')? as u64;
            continue;
        }
        if let Ok(event) = serde_json::from_slice::<Value>(&line) {
            visit(&event, offset, n);
        }
        offset += n as u64;
    }
    Ok(())
}

fn model_name<'a>(cli: &str, event: &'a Value) -> Option<&'a str> {
    let model = match cli {
        "codex" if event["type"] == "turn_context" => &event["payload"]["model"],
        "claude" if event["type"] == "assistant" && event["isSidechain"] != true
            && event["isMeta"] != true => &event["message"]["model"],
        "agy" if event["type"] == "PLANNER_RESPONSE" && event["source"] == "MODEL" =>
            event.get("model").unwrap_or(&event["model_id"]),
        _ => return None,
    };
    model.as_str().or_else(|| model["id"].as_str())
        .filter(|s| !s.is_empty() && *s != "<synthetic>" && s.len() <= 160)
}

fn unavailable(id: &str, status: &str) -> Value {
    json!({"sessionId":id, "preview":"", "previewRole":null, "model":null,
        "messageCount":null, "modifiedMs":null, "transcriptStatus":status})
}

// Only return the short receipt, never the first prompt. A later list in an
// existing conversation must not take over that conversation's name.
fn prompt_list_id(prompt: &str) -> Option<&str> {
    static HEADER: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = HEADER.get_or_init(|| regex::Regex::new(
        r"^MQ-([a-f0-9]{8})-[1-9][0-9]*-[1-9][0-9]* · Task [1-9][0-9]* of [1-9][0-9]*(?: · .*)?$",
    ).unwrap());
    Some(pattern.captures(prompt.lines().next()?)?.get(1)?.as_str())
}

fn summarize(cli: &str, id: &str, path: &Path) -> io::Result<Value> {
    type Cache = HashMap<PathBuf, (SystemTime, u64, Value)>;
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let meta = path.metadata()?;
    let modified = meta.modified()?;
    if let Some((stamp, size, value)) = cache.lock().ok().and_then(|c| c.get(path).cloned()) {
        if stamp == modified && size == meta.len() { return Ok(value); }
    }

    let mut preview = String::new();
    let mut role: Option<String> = None;
    let mut model = None;
    let mut count = 0u64;
    let mut first_user = true;
    let mut list_id = None;
    let mut public = Vec::new();
    scan(File::open(path)?, meta.len(), |event, _, _| {
        if let Some(name) = model_name(cli, event) {
            model = Some(name.to_owned());
        }
        // Strip tool activity before summarizing. Use the same public parser
        // as the live transcript, including filtering hidden context blocks.
        if cli == "codex" && !matches!(event["payload"]["type"].as_str(),
            Some("message" | "user_message" | "item_completed")) { return; }
        public.clear();
        super::parse_public(cli, event, &mut public);
        for row in &public {
            let Some(who @ ("user" | "assistant")) = row["role"].as_str() else { continue };
            count += 1;
            let text = row["text"].as_str().unwrap_or("").trim();
            if first_user && who == "user" {
                first_user = false;
                list_id = prompt_list_id(text).map(str::to_owned);
            }
            preview = if text.is_empty() && row["images"].is_array() {
                "Image attachment".into()
            } else {
                limited(text, 300).split_whitespace().collect::<Vec<_>>().join(" ")
            };
            role = Some(who.to_owned());
        }
    })?;
    let status = if count > 0 { "available" } else { "empty" };
    let ms = modified.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    let summary = json!({"sessionId":id, "promptListId":list_id, "preview":preview, "previewRole":role,
        "model":model, "messageCount":count, "modifiedMs":ms, "transcriptStatus":status});
    if let Ok(mut map) = cache.lock() {
        if map.len() >= 512 { map.clear(); }
        map.insert(path.to_owned(), (modified, meta.len(), summary.clone()));
    }
    Ok(summary)
}

pub(super) fn summaries(cli: &str, backend: &str, project: &str, distro: Option<&str>, ids: &[String]) -> Vec<Value> {
    let root = session_root(cli, backend, distro);
    ids.iter().map(|id| {
        let Some(root) = root.as_ref() else { return unavailable(id, "unreadable") };
        let Some(path) = locate(cli, root, project, id) else { return unavailable(id, "missing") };
        summarize(cli, id, &path).unwrap_or_else(|_| unavailable(id, "unreadable"))
    }).collect()
}

/// Recovery only. Read backwards by block until we have the most recent
/// public turns. Keep a split record for the next block and never parse a
/// partial record at the end of the search range.
pub(super) fn older_turns(cli: &str, path: &Path, before: u64) -> io::Result<Vec<Value>> {
    use std::io::{Seek, SeekFrom};
    let mut file = File::open(path)?;
    let mut end = before;
    let mut fragment = Vec::new();
    let mut rows = Vec::new();
    while end > 0 && rows.is_empty() {
        let start = end.saturating_sub(1024 * 1024);
        file.seek(SeekFrom::Start(start))?;
        let mut block = vec![0; (end - start) as usize];
        file.read_exact(&mut block)?;
        block.append(&mut fragment);
        let cut = if start == 0 { 0 } else {
            block.iter().position(|&b| b == b'\n').map_or(block.len(), |i| i + 1)
        };
        let mut offset = start + cut as u64;
        for record in block[cut..].split_inclusive(|&b| b == b'\n') {
            if record.last() == Some(&b'\n') && record.len() as u64 <= RECORD_LIMIT {
                if let Ok(event) = serde_json::from_slice::<Value>(record) {
                    let mut batch = Vec::new();
                    super::parse_public(cli, &event, &mut batch);
                    super::mark_images(&mut batch, offset, record.len());
                    rows.extend(batch.into_iter().filter(|r| matches!(r["role"].as_str(), Some("assistant" | "user"))));
                }
            }
            offset += record.len() as u64;
        }
        // At most one record spans the left edge. For an oversize one keep
        // a partial prefix without a newline so it cannot become a row.
        block.truncate(cut.min(RECORD_LIMIT as usize));
        fragment = block;
        end = start;
    }
    rows.drain(..rows.len().saturating_sub(super::KEEP / 2));
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const ID: &str = "01234567-89ab-4cde-8abc-0123456789ab";

    fn scratch() -> PathBuf {
        let path = std::env::temp_dir().join(format!("made-history-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn guest_roots_are_scoped_to_the_launch_target() {
        assert_eq!(guest_path("Ubuntu", "/root/.codex").unwrap(),
            PathBuf::from(r"\\wsl.localhost\Ubuntu\root\.codex"));
        assert_eq!(guest_path("Ubuntu", "/mnt/d/test profile/.claude").unwrap(),
            PathBuf::from(r"D:\test profile\.claude"));
        assert!(guest_path("..", "/home/demo").is_none());
        assert!(guest_path("Ubuntu", "/../Other/home/demo").is_none());
        assert!(guest_path("Ubuntu", "relative/path").is_none());
    }

    #[test]
    fn codex_summary_checks_the_exact_indexed_rollout_and_counts_only_public_text() {
        let root = scratch();
        let dir = root.join("sessions");
        fs::create_dir(&dir).unwrap();
        let name = format!("rollout-old-{ID}.jsonl");
        let path = dir.join(&name);
        let db_path = root.join("state_5.sqlite");
        let db = Connection::open(&db_path).unwrap();
        db.execute("CREATE TABLE threads(id TEXT, rollout_path TEXT)", []).unwrap();
        db.execute("INSERT INTO threads VALUES(?1,?2)", [ID, &format!("/custom/profile/sessions/{name}")]).unwrap();
        drop(db);
        let events = [
            json!({"type":"session_meta","payload":{"id":ID,"cwd":"/repo","source":"cli"}}),
            json!({"type":"turn_context","payload":{"model":"demo-model"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"developer","content":"hidden"}}),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"hello"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":"answer"}}),
            json!({"type":"response_item","payload":{"type":"function_call_output","output":"hidden"}}),
            json!({"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"answer"}}),
        ];
        fs::write(&path, events.iter().map(|e| format!("{e}\n")).collect::<String>()).unwrap();
        assert_eq!(locate("codex", &root, "/repo", ID), Some(path.clone()));
        assert!(locate("codex", &root, "/elsewhere", ID).is_none());
        let meta = summarize("codex", ID, &path).unwrap();
        assert_eq!(meta["preview"], "answer");
        assert_eq!(meta["previewRole"], "assistant");
        assert_eq!(meta["messageCount"], 2);
        assert_eq!(meta["model"], "demo-model");
        assert_eq!(meta["transcriptStatus"], "available");
        assert!(!meta.to_string().contains("hidden"));
        fs::remove_file(path).unwrap();
        fs::remove_file(db_path).unwrap();
        fs::remove_dir(dir).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn history_recognizes_only_a_list_that_started_the_conversation() {
        let root = scratch();
        let path = root.join("run.jsonl");
        let question = |text: &str| json!({"type":"event_msg","payload":{
            "type":"user_message","message":text
        }});
        let task = question("MQ-cb2bc41d-1-1 · Task 1 of 7\nPrivate task body");
        let answer = json!({"type":"response_item","payload":{
            "type":"message","role":"assistant","content":"Finished"
        }});
        fs::write(&path, format!("{task}\n{answer}\n")).unwrap();
        let row = summarize("codex",ID,&path).unwrap();
        assert_eq!(row["promptListId"], "cb2bc41d");
        assert_eq!(row["preview"], "Finished");
        assert!(!row.to_string().contains("Private task body"));
        fs::write(&path, format!("{}\n{task}\n{answer}\n",question("Ordinary chat"))).unwrap();
        assert!(summarize("codex",ID,&path).unwrap()["promptListId"].is_null());
        assert_eq!(prompt_list_id("MQ-01234567-3-15 · Task 3 of 7 · Follow-up"),Some("01234567"));
        assert_eq!(prompt_list_id("Explain MQ-cb2bc41d-1-1 · Task 1 of 7"),None);
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn claude_slugs_and_cached_previews_follow_the_real_file() {
        let root = scratch();
        let projects = root.join("projects");
        let dir = projects.join("-home-demo-my-repo");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{ID}.jsonl"));
        fs::write(&path, b"{\"type\":\"system\"}\n").unwrap();
        assert_eq!(locate("claude", &root, "/home/demo/my.repo", ID), Some(path.clone()));
        assert_eq!(summarize("claude", ID, &path).unwrap()["transcriptStatus"], "empty");
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{}", json!({"type":"user","message":{"content":"visible"}})).unwrap();
        writeln!(file, "{}", json!({"type":"assistant","message":{"model":"claude","content":[
            {"type":"thinking","thinking":"private"},{"type":"tool_use","name":"Read","input":{}}
        ]}})).unwrap();
        writeln!(file, "{}", json!({"type":"user","isMeta":true,"message":{"content":"private"}})).unwrap();
        file.write_all(b"{\"type\":\"user\"").unwrap();
        drop(file);
        let meta = summarize("claude", ID, &path).unwrap();
        assert_eq!(meta["messageCount"], 1);
        assert_eq!(meta["preview"], "visible");
        assert_eq!(meta["previewRole"], "user");
        assert_eq!(meta["model"], "claude");
        fs::remove_file(path).unwrap();
        assert!(locate("claude", &root, "/home/demo/my.repo", ID).is_none());
        fs::remove_dir(dir).unwrap();
        fs::remove_dir(projects).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn agy_handles_alternate_brain_and_empty_full_log() {
        let root = scratch();
        let dir = root.join("antigravity/brain").join(ID).join(".system_generated/logs");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("transcript.jsonl");
        let full = dir.join("transcript_full.jsonl");
        fs::write(&full, b"").unwrap();
        let row = json!({"type":"USER_INPUT","source":"USER_EXPLICIT","status":"DONE",
            "content":"<USER_REQUEST>public</USER_REQUEST>hidden"});
        fs::write(&path, format!("{row}\n")).unwrap();
        assert_eq!(locate("agy", &root.join("antigravity-cli"), "/repo", ID), Some(path.clone()));
        assert_eq!(summarize("agy", ID, &path).unwrap()["preview"], "public");
        fs::remove_file(path).unwrap();
        fs::remove_file(full).unwrap();
        for p in dir.ancestors().take_while(|p| p.starts_with(&root)) { fs::remove_dir(p).unwrap(); }
    }

    #[test]
    fn recovery_finds_text_across_a_large_split_record() {
        let root = scratch();
        let path = root.join("session.jsonl");
        let text = json!({"type":"event_msg","payload":{"type":"user_message","message":"visible"}});
        let ignored = json!({"type":"response_item","payload":{"type":"reasoning","private":"x".repeat(1_100_000)}});
        let body = format!("{text}\n{ignored}\n");
        fs::write(&path, &body).unwrap();
        for end in [text.to_string().len()+1, body.len()-7, body.len()] {
            let rows = older_turns("codex", &path, end as u64).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["text"], "visible");
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn initial_read_recovers_messages_evicted_by_tool_events() {
        let root = scratch();
        let path = root.join("session.jsonl");
        let mut file = File::create(&path).unwrap();
        writeln!(file, "{}", json!({"type":"event_msg","payload":{"type":"user_message","message":"visible"}})).unwrap();
        for _ in 0..410 {
            writeln!(file, "{}", json!({"type":"event_msg","payload":{"type":"task_complete"}})).unwrap();
        }
        drop(file);
        let batch = super::super::read_chat("codex", &path, "").unwrap();
        assert_eq!(batch["messages"][0]["text"], "visible");
        assert_eq!(batch["status"], "available");
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
