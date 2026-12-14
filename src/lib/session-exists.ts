import { useAppStore } from "../store";
import { invoke } from "@tauri-apps/api/core";
import { getCachedDistro } from "./wsl-cache";
import { validSessionId } from "./session-ownership";
import { supportsSessionResume } from "./session-resume";
import { toWslPath } from "./terminal-config";
import type { TerminalBackend, TerminalType } from "../types";

/** Backend answer: `checked` false means we could not look, not "absent". */
interface SessionFileCheck {
  exists: boolean;
  checked: boolean;
}

/**
 * Is it safe to spawn with `--resume <id>`?
 *
 * The one thing the CLI actually requires is a transcript at
 * `~/.claude/projects/<encoded-cwd>/<id>.jsonl`. Nothing else is authoritative:
 *
 * - `sessions-index.json` (what this used to read) has not been written by
 *   Claude since early 2026. It is absent from nearly every project dir, and an
 *   absent index made this function fail open on EVERY id — so a session id
 *   that never existed sailed straight through to `--resume` and the pane came
 *   up showing "No conversation found with session ID: …".
 * - `~/.claude/sessions/<pid>.json` sidecars name ids that are frequently
 *   provisional; a third of them point at sessions that have no transcript.
 *
 * An id with no transcript also means no conversation was ever written under
 * it, so dropping it and starting fresh cannot lose work.
 *
 * A verified restore can survive an unavailable host. Picking a replacement
 * requires a positive check before teardown.
 */
export async function sessionStillExists(
  terminalType: TerminalType,
  sessionId: string,
  projectPath: string,
  backend: TerminalBackend,
  serverId?: string,
  intent: "restore" | "switch" = "restore",
): Promise<boolean> {
  const unknown = intent === "restore";
  if (!supportsSessionResume(terminalType)) return true;
  if (!validSessionId(sessionId)) return false;
  if (backend === "ssh" || serverId) {
    if (intent !== "switch") return true;
    const server = useAppStore.getState().servers.find(s => s.id === serverId);
    if (!server?.sshKeyPath || server.authMethod !== "ssh-key") return false;
    try {
      const check = await invoke<SessionFileCheck>("session_file_exists_ssh", {
        host: server.host, username: server.username, identityFile: server.sshKeyPath,
        remoteProjectPath: projectPath, terminalType, sessionId,
      });
      return !!check?.checked && check.exists;
    } catch { return false; }
  }

  // Codex and Antigravity store sessions outside Claude's project directory.
  if (terminalType === "codex" || terminalType === "agy") {
    try {
      let check: SessionFileCheck;
      if (backend === "native") {
        check = await invoke<SessionFileCheck>("cli_session_exists_native", {
          terminalType,
          sessionId,
          projectPath: projectPath || null,
        });
      } else if (backend === "windows") {
        check = await invoke<SessionFileCheck>("cli_session_exists_windows", {
          terminalType,
          sessionId,
          projectPath: projectPath || null,
        });
      } else {
        const distro = getCachedDistro();
        check = await invoke<SessionFileCheck>("cli_session_exists", {
          terminalType,
          sessionId,
          distro: distro || null,
          // Codex records the cwd in WSL form; the callers hand us a Windows
          // path on this backend, so convert or the cwd check compares two
          // different spellings of the same directory and drops a live session.
          projectPath: (projectPath && toWslPath(projectPath)) || null,
        });
      }
      if (!check?.checked) return unknown;
      return check.exists;
    } catch {
      return unknown;
    }
  }

  if (!projectPath) return unknown;
  try {
    let check: SessionFileCheck;
    if (backend === "native") {
      check = await invoke<SessionFileCheck>("claude_session_file_exists_native", {
        projectPath,
        sessionId,
      });
    } else if (backend === "windows") {
      check = await invoke<SessionFileCheck>("claude_session_file_exists_windows", {
        projectPath,
        sessionId,
      });
    } else {
      // Callers hand us the pane's workingDir, which on this backend is a
      // WINDOWS path — Claude's project-dir key is built from the Unix one.
      // (toWslPath is idempotent, so an already-converted path is safe.)
      const wslCwd = toWslPath(projectPath);
      if (!wslCwd) return unknown;
      const distro = getCachedDistro();
      check = await invoke<SessionFileCheck>("claude_session_file_exists", {
        projectPath: wslCwd,
        sessionId,
        distro: distro || null,
      });
    }
    if (!check?.checked) return unknown; // could not look → keep the id
    return check.exists;
  } catch {
    return unknown;
  }
}
