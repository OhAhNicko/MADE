//! Resolve only the Codex process started for this particular pane. A missed
//! title or unavailable procfs never justifies selecting a recent conversation.
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

// Run the same reader inside the target Linux namespace. Only the UUID may
// leave it. The launch token and project are JSON on stdin, never shell text.
const LOOKUP: &str = r#"import json, os, re, stat, sys
probe, project = json.load(sys.stdin.buffer)
proc = '/proc'
uid = os.geteuid()
tag = b'\0MADE_SESSION_PROBE=' + probe.encode('ascii') + b'\0'
codex = re.compile(r'codex(?:-(?:x86_64|aarch64)-unknown-linux-(?:gnu|musl))?')
rollout = re.compile(r'rollout-[^/]+-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl')

def tagged(pid):
    # Compare one complete NUL-delimited entry. Never decode or return the
    # environment. Keep only the overlap between bounded reads.
    tail = b'\0'
    with open(pid + '/environ', 'rb') as f:
        for _ in range(64):
            block = f.read(8192)
            if not block: return False
            if tag in tail + block: return True
            tail = (tail + block)[-len(tag):]
    raise ValueError()

def launched(pid):
    # Stop at MADE's exact title flag, before positional user input.
    with open(pid + '/cmdline', 'rb', buffering=0) as f:
        def arg():
            value = bytearray()
            for _ in range(512):
                c = f.read(1)
                if not c: raise ValueError()
                if c == b'\0': return bytes(value)
                value += c
            raise ValueError()
        arg()
        for _ in range(16):
            flag = arg()
            if flag == b'-c':
                if arg() == b'tui.terminal_title=[\x27thread-id\x27]': return True
            elif flag in (b'-m', b'--model', b'--sandbox', b'--ask-for-approval'):
                arg()
            elif flag not in (b'--approve-for-me', b'--dangerously-bypass-approvals-and-sandbox'):
                return False
    return False

def direct(pid):
    # npm's Node launcher may sit between MADE and Codex. Reject any other
    # tagged parent, including tool shells and nested interactive clients.
    for depth in range(2):
        with open(pid + '/stat', 'rb') as f:
            parent = int(f.read(4096).rsplit(b')', 1)[1].split()[1])
        if parent <= 1: return True
        pid = proc + '/' + str(parent)
        if os.stat(pid).st_uid != uid: return True
        exe = os.path.basename(os.readlink(pid + '/exe'))
        if codex.fullmatch(exe): return False
        if not tagged(pid): return True
        if depth or exe not in ('node', 'nodejs', 'bun'): return False
    return False

def identity(pid):
    writers = {}
    with os.scandir(pid + '/fd') as fds:
        for count, fd in enumerate(fds):
            if count >= 4096: return
            try: path = os.readlink(fd.path)
            except FileNotFoundError: continue
            match = rollout.fullmatch(os.path.basename(path))
            if not match or '/sessions/' not in path: continue
            with open(pid + '/fdinfo/' + fd.name, 'rb') as f:
                flags = re.search(rb'^flags:\s+([0-7]+)', f.read(4096), re.M)
            if not flags: return
            if int(flags[1], 8) & os.O_ACCMODE == os.O_RDONLY: continue
            writers[path] = (fd.path, match[1])
    if len(writers) != 1: return
    path, (fd, sid) = next(iter(writers.items()))
    st = os.stat(fd)
    if st.st_uid != uid or not stat.S_ISREG(st.st_mode) or not os.path.samefile(fd, path): return
    # Read only the first bounded session_meta record via the open file.
    with open(fd, 'rb', opener=lambda p, flags: os.open(p, flags | os.O_NONBLOCK)) as f:
        if not os.path.samestat(st, os.fstat(f.fileno())): return
        first = f.readline(524288)
    if not first.endswith(b'\n'): return
    row = json.loads(first)
    meta = row.get('payload')
    if row.get('type') != 'session_meta' or not isinstance(meta, dict): return
    if meta.get('id') != sid or meta.get('thread_source') not in (None, 'user'): return
    if meta.get('originator') not in (None, '', 'codex-tui'): return
    if meta.get('source') != 'cli' and not (meta.get('source') == 'vscode' and meta.get('originator') == 'codex-tui'): return
    if any(meta.get(k) for k in ('parent_thread_id', 'parent_session_id', 'agent_role', 'subagent', 'archived', 'is_sidechain', 'isSidechain')): return
    if not os.path.samefile(meta.get('cwd', ''), project): return
    if os.path.samestat(st, os.stat(fd)) and tagged(pid): return sid

with os.scandir(proc) as entries:
    found = None
    for count, entry in enumerate(entries):
        if count >= 16384: sys.exit()
        if not entry.name.isdigit(): continue
        pid = entry.path
        try:
            if entry.stat(follow_symlinks=False).st_uid != uid: continue
            if not codex.fullmatch(os.path.basename(os.readlink(pid + '/exe'))): continue
            tty = os.readlink(pid + '/fd/0')
            if not re.fullmatch(r'/dev/pts/[0-9]+', tty) or os.readlink(pid + '/fd/1') != tty: continue
            if not os.path.samefile(pid + '/cwd', project) or not launched(pid) or not tagged(pid): continue
            if not direct(pid): continue
            if found: sys.exit()
            found = pid
        except (OSError, ValueError, IndexError):
            continue
if found:
    result = identity(found)
    if result: print(result)
"#;

fn valid_probe(probe: &str) -> bool {
    probe.len() == 32 && probe.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn lookup(mut command: Command, probe: &str, project: &str, script: &str) -> Option<String> {
    let input = serde_json::to_vec(&(probe, project)).ok()?;
    // One small stdin write, one UUID on stdout. Avoid blocking on a wedged
    // guest or on an unavailable filesystem in an SSH-mounted working tree.
    if input.len() > 4096 {
        return None;
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut child = command.args(["-I", "-B", "-S", "-c", script])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().ok()?;
    if child.stdin.take()?.write_all(&input).is_ok() {
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    if !status.success() {
                        return None;
                    }
                    let mut line = String::new();
                    child.stdout.take()?.take(39).read_to_string(&mut line).ok()?;
                    let id = line.trim();
                    return (id.len() == 36 && uuid::Uuid::try_parse(id).is_ok()).then(|| id.to_owned());
                }
                Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
                _ => break,
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    None
}

#[tauri::command]
pub async fn codex_pane_identity(
    backend: String,
    distro: Option<String>,
    probe: String,
    project_path: String,
) -> Result<Option<String>, String> {
    if !valid_probe(&probe) || !project_path.starts_with('/') || project_path.contains('\0')
        || project_path.len() > 4096 {
        return Ok(None);
    }
    let command = match backend.as_str() {
        "wsl" if cfg!(windows) => {
            if distro.as_deref().is_some_and(|d| d.starts_with('-') || d.contains(['/', '\\', '\0'])) {
                return Ok(None);
            }
            let mut command = crate::wsl_command_in(distro.as_deref().filter(|d| !d.is_empty()));
            command.args(["-e", "/usr/bin/python3"]);
            command
        }
        "native" if cfg!(target_os = "linux") => Command::new("/usr/bin/python3"),
        _ => return Ok(None),
    };
    Ok(tauri::async_runtime::spawn_blocking(move || lookup(command, &probe, &project_path, LOOKUP))
        .await.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_complete_lowercase_launch_probe_is_accepted() {
        assert!(valid_probe("1234567890abcdef1234567890abcdef"));
        assert!(!valid_probe("1234567890ABCDEF1234567890ABCDEF"));
        assert!(!valid_probe("1234567890abcdef1234567890abcde"));
        assert!(!valid_probe("1234567890abcdef1234567890abcde*"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn only_a_tagged_interactive_writer_can_identify_its_own_rollout() {
        use std::{fs, os::unix::fs::symlink};
        if !std::path::Path::new("/usr/bin/python3").is_file() { return; }
        let root = std::env::temp_dir().join(format!("made-pane-{}", uuid::Uuid::new_v4()));
        let pid = root.join("42");
        for dir in ["42/fd", "42/fdinfo", "sessions"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let probe = "0123456789abcdef0123456789abcdef";
        let id = "01900000-1000-4010-9abc-123456789abc";
        symlink("/opt/codex", pid.join("exe")).unwrap();
        symlink(&root, pid.join("cwd")).unwrap();
        symlink("/dev/pts/2", pid.join("fd/0")).unwrap();
        symlink("/dev/pts/2", pid.join("fd/1")).unwrap();
        fs::write(pid.join("stat"), "42 (codex) S 1 1 1").unwrap();
        fs::write(pid.join("environ"), format!("MADE_SESSION_PROBE={probe}\0")).unwrap();
        fs::write(pid.join("cmdline"), "codex\0-c\0tui.terminal_title=['thread-id']\0").unwrap();
        let file = root.join(format!("sessions/rollout-example-{id}.jsonl"));
        let header = serde_json::json!({"type":"session_meta","payload":{
            "id":id,"cwd":root,"source":"cli","thread_source":"user"
        }});
        fs::write(&file, format!("{header}\n")).unwrap();
        symlink(&file, pid.join("fd/3")).unwrap();
        fs::write(pid.join("fdinfo/3"), "flags:\t0102001\n").unwrap();

        // Never consult the real process table, even when running locally.
        let script = LOOKUP.replace("proc = '/proc'", "proc = os.getcwd()");
        assert!(!script.contains("/proc"));
        let run = |token| {
            let mut command = Command::new("/usr/bin/python3");
            command.current_dir(&root);
            lookup(command, token, root.to_str().unwrap(), &script)
        };
        assert_eq!(run(probe).as_deref(), Some(id));
        assert_eq!(run("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), None);
        fs::write(pid.join("fdinfo/3"), "flags:\t0100000\n").unwrap();
        assert_eq!(run(probe), None);
        fs::remove_dir_all(&root).unwrap();
    }
}
