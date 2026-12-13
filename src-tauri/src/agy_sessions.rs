//! Antigravity keeps session metadata in SQLite and the last conversation for
//! each absolute workspace in a separate cache. Only explicit workspace matches
//! may be resumed. Never guess from a project basename or a global timestamp.
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};

const ROOT: &str = ".gemini/antigravity-cli";
const CACHE: &str = "cache/last_conversations.json";

// Shared by the native and guest readers. Keep rows for other workspaces and
// child sessions until the cache is reconciled, so a stale cache can never
// override a known parent or workspace. No prompts or raw summaries are read.
const QUERY: &str = r#"
SELECT conversation_id, substr(title, 1, 100), workspace_uris,
       coalesce(parent_conversation_id, '') = '' AND coalesce(nesting_depth, 0) = 0,
       CASE WHEN typeof(last_modified_time) IN ('integer','real')
            THEN cast(last_modified_time * (CASE WHEN last_modified_time < 100000000000 THEN 1000 ELSE 1 END) AS integer)
            ELSE coalesce(cast(round((julianday(last_modified_time)-2440587.5)*86400000) AS integer), 0)
       END
FROM conversation_summaries
ORDER BY last_modified_time DESC
"#;

fn valid(id: &str) -> bool {
    super::is_uuid_stem(id) && uuid::Uuid::try_parse(id).is_ok()
}

fn same_path(a: &Path, b: &Path) -> bool {
    if !a.is_absolute() || !b.is_absolute() {
        return false;
    }
    #[cfg(windows)]
    {
        a.components()
            .map(|p| p.as_os_str().to_ascii_lowercase())
            .eq(b.components().map(|p| p.as_os_str().to_ascii_lowercase()))
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn matches_uri(uri: &str, project: &Path) -> bool {
    let Ok(url) = tauri::Url::parse(uri) else {
        return false;
    };
    url.scheme() == "file"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.to_file_path().is_ok_and(|p| same_path(&p, project))
}

fn cached_id(root: &Path, project: &Path) -> Option<String> {
    let file = std::fs::File::open(root.join(CACHE)).ok()?;
    let cache: Value = serde_json::from_reader(file.take(4 * 1024 * 1024)).ok()?;
    cache.as_object()?.iter().find_map(|(path, value)| {
        let id = value.as_str()?;
        (same_path(Path::new(path), project) && valid(id)).then(|| id.to_owned())
    })
}

fn entry(id: &str, title: &str, updated: u64) -> Value {
    let modified = if updated == 0 {
        String::new()
    } else {
        super::iso8601_utc(updated)
    };
    json!({
        "sessionId": id, "summary": title, "customTitle": "", "firstPrompt": "",
        "messageCount": 0, "created": "", "modified": modified, "updatedMs": updated,
        "gitBranch": "", "isSidechain": false,
    })
}

fn summaries(
    root: &Path,
    project: &Path,
    cached: &mut Option<String>,
) -> rusqlite::Result<Vec<Value>> {
    let conn = Connection::open_with_flags(
        root.join("conversation_summaries.db"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    conn.busy_timeout(std::time::Duration::from_millis(250))?;
    let mut statement = conn.prepare(QUERY)?;
    let mut rows = statement.query([])?;
    let mut entries = Vec::new();
    while let Some(row) = rows.next()? {
        let Ok(id) = row.get::<_, String>(0) else {
            continue;
        };
        if Some(&id) == cached.as_ref() {
            *cached = None;
        }
        if entries.len() >= 30 {
            if cached.is_none() {
                break;
            }
            continue;
        }
        if !valid(&id) || !row.get::<_, bool>(3).unwrap_or(false) {
            continue;
        }
        let Ok(workspaces) = row.get::<_, String>(2) else {
            continue;
        };
        let Ok(uris) = serde_json::from_str::<Vec<String>>(&workspaces) else {
            continue;
        };
        if uris.iter().any(|u| matches_uri(u, project)) {
            let title: String = row.get(1).unwrap_or_default();
            entries.push(entry(&id, &title, row.get(4).unwrap_or(0)));
        }
    }
    Ok(entries)
}

pub(super) fn list(home: &str, project_path: &str) -> Result<String, String> {
    let root = Path::new(home).join(ROOT);
    let project = Path::new(project_path);
    let mut cached = cached_id(&root, project);
    let mut entries = summaries(&root, project, &mut cached).unwrap_or_default();
    if let Some(id) = cached {
        // The global cache changes when *any* project has a new conversation.
        // A missing per-session timestamp must not claim a newly launched pane.
        let updated = session_files(&root, &id)
            .iter()
            .map(|p| super::file_mtime_ms(p))
            .max()
            .unwrap_or(0);
        entries.push(entry(&id, "", updated));
    }
    entries.sort_by_key(|row| std::cmp::Reverse(row["updatedMs"].as_u64().unwrap_or(0)));
    entries.truncate(30);
    serde_json::to_string(&entries).map_err(|e| e.to_string())
}

fn session_files(root: &Path, id: &str) -> [PathBuf; 3] {
    ["db", "db-wal", "pb"].map(|ext| root.join("conversations").join(format!("{id}.{ext}")))
}

/// Never discard a saved session because a host, share or storage root could
/// not be inspected. Older Antigravity builds used .pb in place of SQLite.
pub(super) fn exists(home: &str, session_id: &str) -> Option<bool> {
    if !valid(session_id) {
        return None;
    }
    let root = Path::new(home).join(ROOT);
    let dir = root.join("conversations");
    std::fs::read_dir(&dir).ok()?;
    let [db, _, pb] = session_files(&root, session_id);
    Some(db.try_exists().ok()? || pb.try_exists().ok()?)
}

pub(super) fn guest_exists_script(session_id: &str) -> String {
    if !valid(session_id) {
        return ":".into();
    }
    format!(
        r#"dir="$HOME/{ROOT}/conversations"
if [ -r "$dir" ] && [ -x "$dir" ] && [ -d "$dir" ]; then
  if [ -f "$dir/{session_id}.db" ] || [ -f "$dir/{session_id}.pb" ]; then echo 1; else echo 0; fi
fi"#
    )
}

pub(super) fn guest_script(project_path: &str) -> String {
    let python = r#"import json, os, re, sqlite3, sys, time
from pathlib import Path
from urllib.parse import urlsplit, unquote
root = Path.home() / '.gemini/antigravity-cli'
project = Path(sys.argv[1])
if not project.is_absolute():
    print('[]')
    sys.exit(0)

def valid(s):
    return isinstance(s, str) and re.fullmatch(r'(?i)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', s)

def matches(uri):
    if not isinstance(uri, str): return False
    try:
        u = urlsplit(uri)
        return (u.scheme == 'file' and u.netloc in ('', 'localhost') and not u.query and
                not u.fragment and Path(unquote(u.path)) == project)
    except ValueError:
        return False

def entry(sid, title, ms):
    ms = max(ms, 0)
    stamp = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(ms/1000)) if ms else ''
    return dict(sessionId=sid, summary=title or '', customTitle='', firstPrompt='',
                messageCount=0, created='', modified=stamp, updatedMs=ms, gitBranch='', isSidechain=False)

cached = None
try:
    with (root / 'cache/last_conversations.json').open(encoding='utf-8') as f:
        cache = json.loads(f.read(4*1024*1024))
    if isinstance(cache, dict):
        cached = next((sid for path, sid in cache.items() if Path(path) == project and valid(sid)), None)
except (ValueError, OSError):
    pass

rows = []
try:
    db = (root / 'conversation_summaries.db').as_uri() + '?mode=ro'
    conn = sqlite3.connect(db, uri=True, timeout=.25)
    for sid, title, raw, top, ms in conn.execute("""__QUERY__"""):
        if sid == cached: cached = None
        if len(rows) >= 30:
            if cached is None: break
            continue
        if not valid(sid) or not top: continue
        try: uris = json.loads(raw)
        except (ValueError, TypeError): continue
        if isinstance(uris, list) and any(matches(u) for u in uris):
            rows.append(entry(sid, title, ms))
except (sqlite3.Error, OSError):
    pass

if cached:
    updated = 0
    for ext in ('.db', '.db-wal', '.pb'):
        try:
            updated = max(updated, (root / 'conversations' / (cached + ext)).stat().st_mtime_ns // 1000000)
        except OSError:
            pass
    rows.append(entry(cached, '', updated))
rows.sort(key=lambda r:r['updatedMs'], reverse=True)
print(json.dumps(rows[:30]))
"#.replace("__QUERY__", QUERY);
    format!(
        "python3 - {} <<'MADE_AGY_PY'\n{python}MADE_AGY_PY\n",
        super::shell_escape(project_path)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    const SID: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const CHILD: &str = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const OTHER: &str = "cccccccc-dddd-eeee-ffff-000000000000";

    #[test]
    fn exact_workspace_only_and_no_child_threads_even_with_a_stale_cache() {
        let home = std::env::temp_dir().join(format!("made-agy-{}", uuid::Uuid::new_v4()));
        let root = home.join(ROOT);
        std::fs::create_dir_all(root.join("cache")).unwrap();
        let project = home.join("owner's project");
        let project = project.to_str().unwrap();
        let home = home.to_str().unwrap();
        let uri = tauri::Url::from_directory_path(project)
            .unwrap()
            .to_string();
        let other = tauri::Url::from_directory_path(Path::new(home).join("other/owner's project"))
            .unwrap()
            .to_string();
        let conn = Connection::open(root.join("conversation_summaries.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries(
            conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT,
            nesting_depth INTEGER, last_modified_time DATETIME);",
        )
        .unwrap();
        for (sid, workspace, parent, depth) in [
            (SID, &uri, "", 0),
            (CHILD, &uri, SID, 1),
            (OTHER, &other, "", 0),
        ] {
            conn.execute("INSERT INTO conversation_summaries VALUES(?1, 'Build', ?2, ?3, ?4, '2026-01-01T00:00:00.123Z')",
                rusqlite::params![sid, json!([workspace]).to_string(), parent, depth]).unwrap();
        }
        drop(conn);
        for stale in [OTHER, CHILD] {
            std::fs::write(root.join(CACHE), json!({ (project): stale }).to_string()).unwrap();
            let rows: Vec<Value> = serde_json::from_str(&list(home, project).unwrap()).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["sessionId"], SID);
            assert_eq!(rows[0]["updatedMs"], 1767225600123_u64);
            assert_eq!(rows[0]["modified"], "2026-01-01T00:00:00Z");
        }
        assert_eq!(list(home, "").unwrap(), "[]");
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn cache_fallback_checks_its_own_timestamp_without_creating_a_database() {
        let home = std::env::temp_dir().join(format!("made-agy-{}", uuid::Uuid::new_v4()));
        let root = home.join(ROOT);
        std::fs::create_dir_all(root.join("cache")).unwrap();
        let home = home.to_str().unwrap();
        std::fs::write(root.join(CACHE), json!({ (home): SID }).to_string()).unwrap();
        assert_eq!(exists(home, SID), None);
        let rows: Vec<Value> = serde_json::from_str(&list(home, home).unwrap()).unwrap();
        assert_eq!(rows[0]["sessionId"], SID);
        assert_eq!(rows[0]["updatedMs"], 0);
        std::fs::create_dir(root.join("conversations")).unwrap();
        std::fs::write(
            root.join("conversations").join(format!("{SID}.db")),
            b"test",
        )
        .unwrap();
        assert_eq!(exists(home, SID), Some(true));
        assert_eq!(exists(home, OTHER), Some(false));
        assert_eq!(exists(home, "../not-a-session"), None);
        assert_eq!(guest_exists_script("$(echo nope)"), ":");
        let rows: Vec<Value> = serde_json::from_str(&list(home, home).unwrap()).unwrap();
        assert!(rows[0]["updatedMs"].as_u64().unwrap() > 0);
        assert!(!root.join("conversation_summaries.db").exists());
        std::fs::remove_dir_all(home).unwrap();
    }
}
