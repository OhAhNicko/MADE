//! Read picker metadata with the CLI installed on the selected backend.
//! Drain stdout concurrently. A Codex catalog is larger than a pipe buffer.
use super::{include_agy_dir, sq, target_from, AiCli, Target};
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const AGY_LIST: &str = r#"exec env PATH="$HOME/.local/bin:$PATH" NO_COLOR=1 agy models"#;
// Ignore banners printed by interactive WSL and remote shell profiles.
const CODEX_LIST: &str = "echo __MADE_CODEX_MODELS__; exec codex debug models";
const UNAVAILABLE: &str = "Could not read the CLI model list";

fn command(target: &Target, cli: AiCli) -> Result<Command, String> {
    let list = match cli {
        AiCli::Codex => CODEX_LIST,
        AiCli::Antigravity => AGY_LIST,
        AiCli::Claude => return Err(UNAVAILABLE.into()),
    };
    match target {
        Target::Wsl { distro } => {
            if distro.as_deref().is_some_and(|d| d.starts_with('-') || d.contains(['/', '\\', '\0'])) {
                return Err("Invalid distribution".into());
            }
            let mut cmd = crate::wsl_command_in(distro.as_deref().filter(|d| !d.is_empty()));
            cmd.args(["--exec", "bash", "-lic", list]);
            Ok(cmd)
        }
        Target::Windows if cli == AiCli::Codex => {
            // npm installs a .cmd shim. Never look for that shim in the open project.
            let mut cmd = crate::hidden_command("cmd.exe");
            cmd.env("NoDefaultCurrentDirectoryInExePath", "1")
                .args(["/d", "/c", "codex debug models"]);
            Ok(cmd)
        }
        Target::Native if cli == AiCli::Codex => {
            let mut cmd = crate::hidden_command("codex");
            cmd.args(["debug", "models"]);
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
            // server must never fall back to a local account.
            cmd.args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
                "-o", "StrictHostKeyChecking=yes", "-i", &key, "--",
                &format!("{username}@{host}"), &format!("{shell} -lic {}", sq(list))]);
            Ok(cmd)
        }
    }
}

pub(crate) fn read(
    cli: AiCli, backend: &str, distro: Option<String>, host: Option<String>,
    username: Option<String>, identity_file: Option<String>, shell: Option<String>,
) -> Result<String, String> {
    let target = target_from(backend, distro, host, username, identity_file, shell)?;
    let cmd = command(&target, cli)?;
    let max_bytes = if cli == AiCli::Codex { 16 * 1024 * 1024 } else { 128 * 1024 };
    let mut text = bounded_stdout(cmd, max_bytes)?;
    if cli == AiCli::Codex && matches!(target, Target::Wsl { .. } | Target::Ssh { .. }) {
        let marker = "__MADE_CODEX_MODELS__";
        let offset = text.find(marker).ok_or(UNAVAILABLE)? + marker.len();
        text.drain(..offset);
    }
    Ok(text)
}

/// Configuration probes use the same timeout and bounded pipe as model discovery.
pub(super) fn bounded_stdout(mut cmd: Command, max_bytes: u64) -> Result<String, String> {
    let deadline = Instant::now() + Duration::from_secs(16);
    let mut child = cmd.stdin(Stdio::null()).stderr(Stdio::null()).stdout(Stdio::piped())
        .spawn().map_err(|_| UNAVAILABLE)?;
    let mut stdout = child.stdout.take().ok_or(UNAVAILABLE)?.take(max_bytes + 1);
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        if stdout.read_to_string(&mut text).is_ok() && text.len() <= max_bytes as usize {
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
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_command_selects_only_the_requested_backend() {
        let cmd = command(&Target::Wsl { distro:Some("Ubuntu".into()) }, AiCli::Antigravity).unwrap();
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(args, ["-d", "Ubuntu", "--exec", "bash", "-lic", AGY_LIST]);
        assert!(command(&Target::Wsl { distro:Some("--help".into()) }, AiCli::Codex).is_err());
        assert!(target_from("ssh", None, None, None, None, None).is_err());
        let target = target_from("ssh", None, Some("host".into()), Some("user".into()),
            Some("id".into()), Some("zsh".into())).unwrap();
        let ssh = command(&target, AiCli::Codex).unwrap();
        let args: Vec<_> = ssh.get_args().collect();
        assert!(args.contains(&std::ffi::OsStr::new("BatchMode=yes")));
        assert!(args.contains(&std::ffi::OsStr::new("StrictHostKeyChecking=yes")));
        assert_eq!(args.last().unwrap().to_string_lossy(), format!("zsh -lic '{}'", CODEX_LIST));
    }

    #[test]
    fn codex_uses_the_login_environment_on_wsl_and_a_fixed_command_on_each_platform() {
        let wsl = command(&Target::Wsl { distro:Some("Ubuntu".into()) }, AiCli::Codex).unwrap();
        assert_eq!(wsl.get_args().collect::<Vec<_>>(), ["-d", "Ubuntu", "--exec", "bash", "-lic", CODEX_LIST]);
        let win = command(&Target::Windows, AiCli::Codex).unwrap();
        assert_eq!(win.get_args().collect::<Vec<_>>(), ["/d", "/c", "codex debug models"]);
        let native = command(&Target::Native, AiCli::Codex).unwrap();
        assert_eq!(native.get_args().collect::<Vec<_>>(), ["debug", "models"]);
    }
}
