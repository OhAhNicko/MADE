//! Read the current account's catalog on the same host as the pane.
//! Only validated ids and display labels are returned to the webview.
use super::{include_agy_dir, sq, target_from, Target};
use serde_json::{json, Value};
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const LIST: &str = r#"exec env PATH="$HOME/.local/bin:$PATH" NO_COLOR=1 agy models"#;
const MAX_BYTES: u64 = 128 * 1024;
const UNAVAILABLE: &str = "Could not read the Antigravity model list";

fn command(target: &Target) -> Result<Command, String> {
    match target {
        Target::Wsl { distro } => {
            if distro.as_deref().is_some_and(|d| d.starts_with('-') || d.contains(['/', '\\', '\0'])) {
                return Err("Invalid distribution".into());
            }
            let mut cmd = crate::wsl_command_in(distro.as_deref().filter(|d| !d.is_empty()));
            cmd.args(["--exec", "bash", "-lic", LIST]);
            Ok(cmd)
        }
        Target::Windows | Target::Native => {
            let windows = matches!(target, Target::Windows);
            let mut cmd = crate::hidden_command(if windows { "agy.exe" } else { "agy" });
            include_agy_dir(&mut cmd, windows);
            cmd.env("NO_COLOR", "1").arg("models");
            Ok(cmd)
        }
        Target::Ssh { host, username, identity_file, shell } => {
            let mut cmd = crate::ssh_background_command();
            let key = crate::expand_home(identity_file)?;
            // Read only from a known SSH host. A missing key or an unreachable
            // server must never fall back to the local Antigravity account.
            cmd.args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
                "-o", "StrictHostKeyChecking=yes", "-i", &key, "--",
                &format!("{username}@{host}"), &format!("{shell} -lic {}", sq(LIST))]);
            Ok(cmd)
        }
    }
}

fn parse(text: &str) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    text.lines().filter_map(|line| {
        let (id, name) = line.split_once('\t')?;
        let (id, name) = (id.trim(), name.trim());
        if id.len() > 101 || !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || name.is_empty() || name.len() > 200 || name.chars().any(char::is_control)
            || !seen.insert(id.to_ascii_lowercase())
        {
            return None;
        }
        Some(json!({"id":id, "name":name}))
    }).collect()
}

fn catalog(cmd: &mut Command) -> Result<Vec<Value>, String> {
    let deadline = Instant::now() + Duration::from_secs(16);
    let mut child = cmd.stdin(Stdio::null()).stderr(Stdio::null()).stdout(Stdio::piped())
        .spawn().map_err(|_| UNAVAILABLE)?;
    let mut stdout = child.stdout.take().ok_or(UNAVAILABLE)?.take(MAX_BYTES + 1);
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        if stdout.read_to_string(&mut text).is_ok() && text.len() <= MAX_BYTES as usize {
            let _ = tx.send(text);
        }
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err(UNAVAILABLE.into()),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(40)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(UNAVAILABLE.into());
            }
        }
    }
    let text = rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| UNAVAILABLE)?;
    let models = parse(&text);
    if models.is_empty() { return Err(UNAVAILABLE.into()); }
    Ok(models)
}

#[tauri::command]
pub async fn composer_agy_models(
    backend: String,
    distro: Option<String>,
    host: Option<String>,
    username: Option<String>,
    identity_file: Option<String>,
    shell: Option<String>,
) -> Result<Vec<Value>, String> {
    let target = target_from(&backend, distro, host, username, identity_file, shell)?;
    tauri::async_runtime::spawn_blocking(move || catalog(&mut command(&target)?))
        .await.map_err(|_| UNAVAILABLE)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_keeps_only_safe_tab_separated_models_in_cli_order() {
        let result = parse(concat!(
            "Fetching available models...\n",
            "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\r\n",
            "gemini-4-neon-xhigh\tDuplicate\n",
            "bad;id\tInvalid\n--arg\tInvalid\nother\t\n",
            "invalid\tWith\tcontrol\n",
            "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\n",
        ));
        assert_eq!(result, vec![
            json!({"id":"gemini-4-neon-xhigh","name":"Gemini 4 Neon (XHigh)"}),
            json!({"id":"claude-sonnet-5-5-high","name":"Claude Sonnet 5.5 (High)"}),
        ]);
    }

    #[test]
    fn catalog_command_selects_only_the_requested_backend() {
        let cmd = command(&Target::Wsl { distro:Some("Ubuntu".into()) }).unwrap();
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(args, ["-d", "Ubuntu", "--exec", "bash", "-lic", LIST]);
        assert!(command(&Target::Wsl { distro:Some("--help".into()) }).is_err());
        assert!(target_from("ssh", None, None, None, None, None).is_err());
        let target = target_from("ssh", None, Some("host".into()), Some("user".into()),
            Some("id".into()), Some("zsh".into())).unwrap();
        let ssh = command(&target).unwrap();
        let args: Vec<_> = ssh.get_args().collect();
        assert!(args.contains(&std::ffi::OsStr::new("BatchMode=yes")));
        assert!(args.last().unwrap().to_string_lossy().starts_with("zsh -lic "));
    }
}
