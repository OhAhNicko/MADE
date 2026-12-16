//! Inspect only known configuration files on the selected CLI host. The helper
//! emits an allowlisted summary before output crosses SSH, WSL or Tauri.
use super::{model_catalog::bounded_stdout, sq, target_from, AiCli, Target};
use serde_json::Value;
use std::process::Command;

const INSPECT: &str = include_str!("inspect_tools.py");
const UNAVAILABLE: &str = "Could not read the CLI settings. Check the host and Python 3.";

fn probe(target: &Target, cli: AiCli, project: &str, kind: &str) -> Result<Command, String> {
    if project.is_empty() || project.len() > 4096 || project.chars().any(char::is_control) {
        return Err("Invalid project folder".into());
    }
    let source = match kind {
        "tools" => INSPECT,
        "skills" | "files" => include_str!("inspect_references.py"),
        _ => return Err("Unknown inventory".into()),
    };
    let script = source.replace("\r\n", "\n");
    let args = ["-I", "-S", "-c", &script, cli.binary(), project, kind];
    let cmd = match target {
        Target::Native | Target::Windows => {
            let mut cmd = crate::hidden_command(if matches!(target, Target::Windows) { "python" } else { "python3" });
            cmd.args(args);
            cmd
        }
        Target::Wsl { distro } => {
            if distro.as_deref().is_some_and(|s| s.starts_with('-') || s.contains(['/', '\\', '\0'])) {
                return Err("Invalid distribution".into());
            }
            let mut cmd = crate::wsl_command_in(distro.as_deref().filter(|s| !s.is_empty()));
            // The profile can set CODEX_HOME or CLAUDE_CONFIG_DIR. Keep the
            // pane path in argv, independent of login shell syntax.
            cmd.args(["--exec", "bash", "-lic", "exec python3 \"$@\"", "made-tools"]).args(args);
            cmd
        }
        Target::Ssh { host, username, identity_file, shell } => {
            let mut cmd = crate::ssh_background_command();
            let key = crate::expand_home(identity_file).map_err(|_| UNAVAILABLE)?;
            let script = format!("exec python3 -I -S -c {} {} {} {}", sq(&script), cli.binary(), sq(project), kind);
            cmd.args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes",
                "-i", &key, "--", &format!("{username}@{host}"), &format!("{shell} -lic {}", sq(&script))]);
            cmd
        }
    };
    Ok(cmd)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    backend: String,
    distro: Option<String>,
    host: Option<String>,
    username: Option<String>,
    identity_file: Option<String>,
    shell: Option<String>,
}

#[tauri::command]
pub async fn composer_tools(cli: String, project_path: String, target: Host, inventory: Option<String>) -> Result<Value, String> {
    let kind = inventory.unwrap_or_else(|| "tools".into());
    let provider = AiCli::parse(&cli)?;
    let target = target_from(&target.backend, target.distro, target.host, target.username,
        target.identity_file, target.shell)?;
    tauri::async_runtime::spawn_blocking(move || {
        let cmd = probe(&target, provider, &project_path, &kind)?;
        let marker = if kind == "tools" { "__MADE_TOOLS__" } else { "__MADE_REFS__" };
        let output = bounded_stdout(cmd, 1024 * 1024).map_err(|_| UNAVAILABLE)?;
        let data = output.lines().rev().find_map(|s| s.strip_prefix(marker)).ok_or(UNAVAILABLE)?;
        serde_json::from_str(data).map_err(|_| UNAVAILABLE.to_owned())
    }).await.map_err(|_| UNAVAILABLE.to_owned())?
}

// An explicit check or browser sign-in must target one unambiguous local
// registration. Project and SSH accounts use the running provider's menu.
// Keep CLI stdout, stderr and callback URLs behind the IPC boundary.
fn auth_target(summary: &Value, name: &str) -> bool {
    if name.is_empty() || name.eq_ignore_ascii_case("all") || name.len() > 100 || !name.as_bytes()[0].is_ascii_alphanumeric()
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
        return false;
    }
    let Some(servers) = summary["servers"].as_array() else { return false };
    if !summary["issues"].as_array().is_some_and(Vec::is_empty) { return false; }
    let mut matching = servers.iter().filter(|s| s["name"] == name);
    let Some(server) = matching.next() else { return false };
    matching.next().is_none() && server["scope"] == "User" && server["disabled"] == false
        && matches!(server["transport"].as_str(), Some("HTTP" | "SSE"))
}

#[tauri::command]
pub async fn composer_mcp_auth(
    cli: String, project_path: String, backend: String, distro: Option<String>,
    name: String, login: bool,
) -> Result<Option<bool>, String> {
    let provider = AiCli::parse(&cli)?;
    if provider == AiCli::Antigravity || !matches!(backend.as_str(), "native" | "windows" | "wsl") {
        return Err("Manage this connection in the CLI.".into());
    }
    let summary = composer_tools(cli.clone(), project_path, Host {
        backend: backend.clone(), distro: distro.clone(), host: None, username: None,
        identity_file: None, shell: None,
    }, None).await?;
    if !auth_target(&summary, &name) { return Err("The registration changed. Refresh the list.".into()); }
    let wsl = backend == "wsl";
    if login {
        let result = if wsl {
            crate::jira_mcp_login(distro.clone(), Some(cli.clone()), Some(name.clone())).await
        } else {
            crate::jira_mcp_login_direct(None, Some(cli.clone()), Some(name.clone())).await
        };
        result.map_err(|_| "The provider did not complete sign-in.")?;
    }
    let result = if wsl {
        crate::jira_mcp_auth_probe(distro, Some(cli), Some(name)).await
    } else {
        crate::jira_mcp_auth_probe_direct(None, Some(cli), Some(name)).await
    };
    result.map_err(|_| "Could not check the registration.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_is_local_only_and_requires_one_unchanged_registration() {
        let server = serde_json::json!({"name":"figma","scope":"User","disabled":false,"transport":"HTTP"});
        let mut summary = serde_json::json!({"issues":[], "servers":[server.clone()]});
        assert!(auth_target(&summary, "figma"));
        for invalid in ["", "-a", "foo bar", "foo;echo", "missing"] {
            assert!(!auth_target(&summary, invalid));
        }
        summary["servers"][0]["scope"] = serde_json::json!("Project");
        assert!(!auth_target(&summary, "figma"));
        summary["servers"].as_array_mut().unwrap().push(server);
        assert!(!auth_target(&summary, "figma"));
    }

    #[test]
    fn tools_probe_keeps_project_in_one_argument_and_rejects_missing_ssh_targets() {
        let path = "/home/user/a 'quoted' folder";
        let target = Target::Wsl { distro: Some("Ubuntu".into()) };
        let cmd = probe(&target, AiCli::Claude, path, "tools").unwrap();
        assert!(cmd.get_args().any(|arg| arg == path));
        assert!(probe(&target, AiCli::Codex, path, "custom").is_err());
        assert!(cmd.get_args().any(|arg| arg == "--exec"));
        assert!(probe(&Target::Wsl { distro: Some("--bad".into()) }, AiCli::Codex, path, "skills").is_err());
        assert!(probe(&target, AiCli::Antigravity, "/project\nother", "files").is_err());
        assert!(target_from("ssh", None, None, None, None, None).is_err());
    }
}
