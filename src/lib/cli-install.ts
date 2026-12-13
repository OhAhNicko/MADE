/**
 * Install an AI CLI on the backend a pane is going to use, streaming the
 * installer's output back live.
 *
 * The UI previews commands from cli-catalog.ts before the user approves them.
 * Rust runs the matching commands in src-tauri/src/cli_install.rs.
 */

import { Channel, invoke } from "@tauri-apps/api/core";
import type { RemoteServer, TerminalBackend } from "../types";
import { type AiCli, type CliStatus, cliStatus, cliTarget, invalidateCliStatus } from "./cli-availability";
import { clearWslCliCache, resolveWslCliPaths } from "./wsl-cache";
import { resolveWindowsCliPaths } from "./windows-cli-cache";
import { resolveNativeCliPaths } from "./macos-cli-cache";
import { detectRemoteCliShells } from "./remote-cli-shells";

export { installCommands } from "./cli-catalog";

/** Exit code the backend reports when the user cancelled. */
export const EXIT_CANCELLED = 130;

export interface CliInstallRun {
  /** Backend-side id — pass to `cancelCliInstall`. */
  id: number;
}

/**
 * Start an install. Resolves as soon as the backend has accepted the job;
 * `onLine` then streams stdout+stderr and `onExit` fires once with the final
 * code (0 = installed, EXIT_CANCELLED = stopped, anything else = failed).
 *
 * Rejects only when the request itself is malformed — an unreachable host or a
 * missing npm shows up as output plus a non-zero exit, not as a throw.
 */
export async function startCliInstall(opts: {
  cli: AiCli;
  backend: TerminalBackend;
  server?: RemoteServer | null;
  onLine: (line: string) => void;
  onExit: (code: number) => void;
}): Promise<CliInstallRun> {
  const onLine = new Channel<string>();
  onLine.onmessage = (line) => opts.onLine(line);
  const onExit = new Channel<number>();
  onExit.onmessage = (code) => opts.onExit(code);

  const id = await invoke<number>("cli_install_start", {
    cli: opts.cli,
    ...cliTarget(opts.backend, opts.server),
    onLine,
    onExit,
  });
  return { id };
}

/** Stop a running install. Safe to call after it has already finished. */
export function cancelCliInstall(id: number): Promise<void> {
  return invoke<void>("cli_install_cancel", { id }).catch(() => {});
}

/**
 * Recheck the target after installation or an explicit refresh, so
 * the pane that follows takes the fast absolute-path spawn instead of the
 * login-shell fallback.
 *
 * Windows installers can update the registry while MADE retains its original
 * PATH. Also probe Antigravity's default install directory before reporting
 * whether a new pane can start.
 */
export async function refreshCliStatus(
  cli: AiCli,
  backend: TerminalBackend,
  server?: RemoteServer | null,
): Promise<CliStatus> {
  invalidateCliStatus(cli, backend, server);
  try {
    if (backend === "wsl") {
      clearWslCliCache();
      await resolveWslCliPaths();
    } else if (backend === "windows") {
      await resolveWindowsCliPaths();
    } else if (backend === "native") {
      await resolveNativeCliPaths();
    } else if (!server || !(await detectRemoteCliShells(server))) {
      return "unknown";
    }
  } catch {
    // A failed refresh is not a failed install — the status probe below is the
    // authority, and the spawn path still has its login-shell fallback.
  }
  invalidateCliStatus(cli, backend, server);
  return cliStatus(cli, backend, server);
}
