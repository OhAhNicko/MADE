//! Read only the active CLI's public conversation. Neither raw JSONL nor
//! internal notes, reasoning blocks or hidden instruction messages cross IPC.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

const TAIL: u64 = 4 * 1024 * 1024;
const GEMINI_LIMIT: u64 = 32 * 1024 * 1024;
const KEEP: usize = 400;

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

fn rollout(root: &Path, id: &str) -> Option<PathBuf> {
    let dir = root.join("sessions");
    let suffix = format!("-{id}.jsonl");
    let matches = |p: &Path| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|s| s.starts_with("rollout-") && s.ends_with(&suffix))
    };
    // A v7 id contains its creation time. Rollout directories use the
    // machine's local date, which can differ from UTC by a day.
    if id.as_bytes()[14] == b'7' {
        let ms = u64::from_str_radix(&id[..13].replace('-', ""), 16).ok()?;
        for t in [ms, ms.saturating_sub(86400000), ms + 86400000] {
            let date = super::iso8601_utc(t);
            let folder = dir.join(date[..10].replace('-', "/"));
            if let Ok(entries) = std::fs::read_dir(folder) {
                if let Some(hit) = entries.flatten().map(|e| e.path()).find(|p| matches(p)) {
                    return Some(hit);
                }
            }
        }
    }
    let mut files = Vec::new();
    super::walk_jsonl(&dir, &mut files);
    files.into_iter().map(|(p, _)| p).find(|p| matches(p))
}

fn locate(cli: &str, backend: &str, project: &str, id: &str, distro: Option<&str>) -> Option<PathBuf> {
    // Metadata-only cache. A newly minted id may not have a file yet.
    type Cache = HashMap<String, (Instant, Option<PathBuf>)>;
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let key = format!("{backend}:{cli}:{distro:?}:{project}:{id}");
    let hit = cache.lock().ok().and_then(|map| map.get(&key).cloned());
    if let Some((at, path)) = hit {
        if at.elapsed() < Duration::from_secs(if path.is_some() { 60 } else { 3 }) {
            return path;
        }
    }
    let resolve = || -> Option<PathBuf> {
        if backend == "wsl" && cli == "claude" {
            return super::resolve_wsl_session_jsonl(&project.replace('\\', "/"), id, distro);
        }
        let home = match backend {
            "wsl" => super::resolve_wsl_home_for(
                if cli == "codex" {
                    super::JiraCli::Codex
                } else {
                    super::JiraCli::Gemini
                },
                distro,
            )?,
            "windows" => PathBuf::from(std::env::var_os("USERPROFILE")?),
            "native" => PathBuf::from(std::env::var_os("HOME")?),
            _ => return None,
        };
        match cli {
            "codex" => {
                let root = std::env::var_os("CODEX_HOME")
                    .map(PathBuf::from)
                    .filter(|p| backend != "wsl" && p.is_absolute())
                    .unwrap_or_else(|| home.join(".codex"));
                rollout(&root, id)
            }
            "gemini" => super::find_gemini_chat_by_id(home.to_str()?, id),
            "claude" => {
                let name = format!("{id}.jsonl");
                let normalized = project.replace('\\', "/");
                let encoded = normalized.replace(['/', ':'], "-");
                let exact = home.join(".claude/projects").join(encoded).join(&name);
                if exact.is_file() {
                    return Some(exact);
                }
                let folder =
                    super::find_claude_project_dir(home.to_str()?, &normalized.replace('/', "\\"), ':')?;
                Some(folder.join(name)).filter(|p| p.is_file())
            }
            _ => None,
        }
    };
    let path = resolve();
    if let Ok(mut map) = cache.lock() {
        if map.len() >= 128 {
            map.clear();
        }
        map.insert(key, (Instant::now(), path.clone()));
    }
    path
}

fn limited(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_owned();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

// Whitelist text parts. In particular do not serialize unknown blocks,
// images, tool arguments, or Gemini thought summaries as message text.
fn content(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return limited(s, 65536);
    }
    let Some(parts) = value.as_array() else {
        return String::new();
    };
    let mut text = String::new();
    for p in parts {
        if matches!(p["type"].as_str(), Some("text" | "output_text") | None) && p["thought"] != true {
            if let Some(t) = p["text"].as_str() {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(&limited(t, 65536 - text.len().min(65536)));
                if text.len() >= 65536 {
                    break;
                }
            }
        }
    }
    text
}

fn message(out: &mut Vec<Value>, role: &str, body: &Value) {
    let mut text = content(body);
    // MADE appends resolved @references to the wire prompt. Keep the
    // conversation and the local prompt history on the user's own words.
    if role == "user" && text.trim_end().ends_with("--- end project memory ---") {
        if let Some(at) = text.rfind("\n\n--- project memory (") {
            text.truncate(at);
        }
    }
    if !text.trim().is_empty() && !text.starts_with("<system-reminder>") {
        out.push(json!({"role": role, "text": text}));
    }
}

fn call(out: &mut Vec<Value>, id: &Value, name: &Value, args: &Value) {
    let Some(name) = name.as_str() else { return };
    let mut label = limited(name, 100);
    let agent = matches!(name, "spawn_agent" | "Task" | "Agent");
    if matches!(
        name,
        "exec_command" | "shell_command" | "shell" | "Bash" | "run_shell_command"
    ) {
        if let Some(cmd) = args["cmd"].as_str().or_else(|| args["command"].as_str()) {
            label = limited(cmd, 4096);
        }
    } else if agent {
        if let Some(agent_name) = args["task_name"]
            .as_str()
            .or_else(|| args["subagent_type"].as_str())
        {
            label = limited(agent_name, 100);
        }
    }
    let role = if agent { "agent" } else { "command" };
    out.push(json!({"role":role, "id":id.as_str(), "text":label}));
}

fn result(out: &mut Vec<Value>, id: &Value, body: &Value) {
    let Some(id) = id.as_str() else { return };
    let raw = content(body);
    let output = limited(&raw, 8192);
    if let Some(row) = out.iter_mut().rev().find(|row| row["id"] == id) {
        row["output"] = Value::String(output);
    } else {
        // The call can be in a previous poll. The receiver patches it by id.
        out.push(json!({"role":"command", "id":id, "text":"", "output":output}));
    }
}

fn codex(out: &mut Vec<Value>, row: &Value) {
    let p = &row["payload"];
    match (row["type"].as_str(), p["type"].as_str()) {
        (Some("event_msg"), Some("user_message")) => message(out, "user", &p["message"]),
        (Some("response_item"), Some("message"))
            if p["role"] == "assistant" && p["phase"] != "analysis" =>
        {
            message(out, "assistant", &p["content"])
        }
        (Some("response_item"), Some("function_call" | "custom_tool_call")) => {
            let args = p["arguments"]
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            call(
                out,
                &p["call_id"],
                &p["name"],
                args.as_ref().unwrap_or(&Value::Null),
            );
        }
        (Some("response_item"), Some("function_call_output" | "custom_tool_call_output")) => {
            result(out, &p["call_id"], &p["output"]);
        }
        _ => {}
    }
}

fn claude(out: &mut Vec<Value>, row: &Value) {
    if row["isMeta"] == true || row["isSidechain"] == true || row["isCompactSummary"] == true {
        return;
    }
    let Some(role @ ("user" | "assistant")) = row["type"].as_str() else {
        return;
    };
    let body = &row["message"]["content"];
    if let Some(parts) = body.as_array() {
        for p in parts {
            match p["type"].as_str() {
                Some("text") => message(out, role, &p["text"]),
                Some("tool_use") => call(out, &p["id"], &p["name"], &p["input"]),
                Some("tool_result") => result(out, &p["tool_use_id"], &p["content"]),
                _ => {}
            }
        }
    } else {
        message(out, role, body);
    }
}

fn gemini(out: &mut Vec<Value>, doc: &Value) {
    let Some(rows) = doc["messages"].as_array() else {
        return;
    };
    for row in rows.iter().skip(rows.len().saturating_sub(KEEP)) {
        match row["type"].as_str() {
            Some("user") => message(out, "user", &row["content"]),
            Some("gemini") => {
                message(out, "assistant", &row["content"]);
                if let Some(tools) = row["toolCalls"].as_array() {
                    for tool in tools {
                        call(out, &tool["id"], &tool["name"], &tool["args"]);
                        let output = &tool["result"][0]["functionResponse"]["response"]["output"];
                        if !output.is_null() {
                            result(out, &tool["id"], output);
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

// Commit through the last newline only. A JSONL writer can flush midway
// through a record (including midway through a UTF-8 code point).
fn lines(cli: &str, bytes: &[u8], skip_first: bool, out: &mut Vec<Value>) -> u64 {
    let Some(last) = bytes.iter().rposition(|b| *b == b'\n') else {
        return 0;
    };
    for line in bytes[..last].split(|b| *b == b'\n').skip(usize::from(skip_first)) {
        let Ok(row) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if cli == "codex" {
            codex(out, &row);
        } else {
            claude(out, &row);
        }
    }
    (last + 1) as u64
}

fn read_chat(cli: &str, path: &Path, previous: &str) -> Result<Value, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    let size = meta.len();
    let stamp = meta
        .modified()
        .ok()
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    let suffix = format!(":{size}:{stamp}");
    if previous.ends_with(&suffix) {
        return Ok(json!({"cursor":previous,"reset":false,"messages":[]}));
    }
    let mut rows = Vec::new();
    let mut reset = true;
    let committed = if cli == "gemini" {
        if size > GEMINI_LIMIT {
            return Err("Chat transcript too large. Open Terminal.".into());
        }
        let doc =
            serde_json::from_reader(std::io::BufReader::new(file.take(size))).map_err(|e| e.to_string())?;
        gemini(&mut rows, &doc);
        size
    } else {
        let mut parts = previous.split(':');
        let offset = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
        let old_size = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
        if offset <= old_size && old_size > 0 && size > old_size && size - offset <= TAIL {
            reset = false;
        }
        let start = if reset { size.saturating_sub(TAIL) } else { offset };
        file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.take(size - start)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        start + lines(cli, &bytes, reset && start > 0, &mut rows)
    };
    if rows.len() > KEEP {
        rows.drain(..rows.len() - KEEP);
    }
    Ok(json!({"cursor":format!("{committed}{suffix}"),"reset":reset,"messages":rows}))
}

#[tauri::command]
pub async fn composer_chat_read(
    cli: String,
    backend: String,
    project_path: String,
    session_id: String,
    distro: Option<String>,
    cursor: Option<String>,
) -> Result<Value, String> {
    if !valid_id(&session_id)
        || !matches!(cli.as_str(), "claude" | "codex" | "gemini")
        || !matches!(backend.as_str(), "wsl" | "windows" | "native")
        || distro
            .as_deref()
            .is_some_and(|d| d.contains(['/', '\\', ':']) || d == "..")
        || matches!(project_path.as_str(), "." | "..")
        || project_path.contains('\0')
        || project_path.len() > 32768
    {
        return Err("Invalid chat session".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = locate(&cli, &backend, &project_path, &session_id, distro.as_deref()) else {
            return Ok(json!({"cursor":cursor,"reset":false,"messages":[]}));
        };
        read_chat(&cli, &path, cursor.as_deref().unwrap_or(""))
    })
    .await
    .map_err(|e| e.to_string())?
}

// Read the backend's own Codex catalog. Only picker metadata crosses IPC.
#[tauri::command]
pub async fn composer_codex_models(backend: String, distro: Option<String>) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = match backend.as_str() {
            "wsl" if !distro.as_deref().is_some_and(|d| d.contains(['/', '\\', ':']) || d == "..") =>
                super::resolve_wsl_home_for(super::JiraCli::Codex, distro.as_deref()),
            "windows" => std::env::var_os("USERPROFILE").map(PathBuf::from),
            "native" => std::env::var_os("HOME").map(PathBuf::from),
            _ => None,
        }.ok_or("Missing CLI home")?;
        let root = std::env::var_os("CODEX_HOME").map(PathBuf::from)
            .filter(|p| backend != "wsl" && p.is_absolute())
            .unwrap_or_else(|| home.join(".codex"));
        let file = File::open(root.join("models_cache.json")).map_err(|e| e.to_string())?;
        let data: Value = serde_json::from_reader(std::io::BufReader::new(file.take(16*1024*1024)))
            .map_err(|e| e.to_string())?;
        Ok(data["models"].as_array().into_iter().flatten()
            .filter(|m| m["visibility"] == "list")
            .map(|m| json!({
                "id": m["slug"], "name": m["display_name"],
                "defaultEffort": m["default_reasoning_level"],
                "efforts": m["supported_reasoning_levels"].as_array().into_iter().flatten()
                    .filter_map(|l| l["effort"].as_str()).collect::<Vec<_>>(),
                "fast": m["service_tiers"].as_array().into_iter().flatten().any(|t| t["id"] == "priority")
                    || m["additional_speed_tiers"].as_array().into_iter().flatten().any(|t| t == "fast"),
            })).collect())
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_exposes_only_public_messages_and_completed_records() {
        let data = concat!(
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"developer\",\"content\":[{\"type\":\"text\",\"text\":\"hidden\"}]}}\n",
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"hello\"}}\n",
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"world\"}]}}\n",
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"reasoning\",\"content\":\"hidden\"}}\n",
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"half"
        );
        let mut out = vec![];
        let next = lines("codex", data.as_bytes(), false, &mut out);
        assert_eq!(
            out,
            vec![
                json!({"role":"user","text":"hello"}),
                json!({"role":"assistant","text":"world"})
            ]
        );
        assert_eq!(
            &data[next as usize..],
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"half"
        );
    }

    #[test]
    fn claude_tools_and_gemini_thoughts_remain_separate_from_text() {
        let mut out = vec![];
        claude(
            &mut out,
            &json!({"type":"assistant","message":{"content":[
            {"type":"thinking","thinking":"hidden"},
            {"type":"tool_use","id":"c","name":"Bash","input":{"command":"ls","other":"secret"}}]}}),
        );
        claude(
            &mut out,
            &json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"c","content":"ok"}]}}),
        );
        gemini(
            &mut out,
            &json!({"messages":[{"type":"gemini","thoughts":["hidden"],"content":[
            {"text":"hidden","thought":true},{"text":"shown"}]}]}),
        );
        assert_eq!(
            out,
            vec![
                json!({"role":"command","id":"c","text":"ls","output":"ok"}),
                json!({"role":"assistant","text":"shown"})
            ]
        );
    }

    #[test]
    fn hides_only_complete_appended_project_memory_in_user_prompts() {
        let prompt = "Read @STATE\n\n--- project memory (demo, knowledge revision 7) ---\n\nbody\n--- end project memory ---\n";
        let mut rows = vec![];
        message(&mut rows, "user", &json!(prompt));
        message(&mut rows, "assistant", &json!(prompt));
        assert_eq!(rows[0]["text"], "Read @STATE");
        assert_eq!(rows[1]["text"], prompt);
    }

    #[test]
    fn session_id_is_never_an_arbitrary_path() {
        assert!(valid_id("01929226-20f1-74bb-b381-8ab95f1f5c99"));
        assert!(!valid_id("../../secrets"));
        assert!(!valid_id("01929226-20f1-74bb-b381-8ab95f1f5c9/"));
    }
}
