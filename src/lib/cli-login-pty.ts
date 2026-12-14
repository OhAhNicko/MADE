import { Channel, invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import type { CliInstallRequest } from "./cli-install-modal";
import { getTerminalConfig, getSshCommand } from "./terminal-config";
import { cliTarget, serverById } from "./cli-availability";
import { ensureRemoteCliShells, pickExecShell } from "./remote-cli-shells";
import { loginArgs } from "./cli-login";

export type AuthStatus = "signed-in" | "signed-out" | "unknown";

export async function authStatus({ cli, backend, serverId }: CliInstallRequest): Promise<AuthStatus> {
  const server = serverById(serverId);
  const target = cliTarget(backend, server);
  if (server) target.shell = pickExecShell(server.detectedCliShells ?? null, cli) ?? target.shell;
  try {
    return await invoke<AuthStatus>("cli_auth_status", { cli, ...target });
  } catch { return "unknown"; }
}

/** A temporary, interactive login PTY. Its buffer and input stay local to
 * the dialog. It never participates in chat, history, indexing or logging. */
export function startLogin(
  req: CliInstallRequest, update: (lines: string[]) => void, exit: (success: boolean) => void,
) {
  const terminal = new Terminal({ cols: 86, rows: 22, scrollback: 20, allowProposedApi: false });
  let id: number | undefined;
  let closed = false;
  const write = (data: string) => {
    if (!closed && id != null) void invoke("pty_write", { ptyId: id, data }).catch(() => {});
  };
  terminal.onData(write);
  const show = () => {
    if (closed) return;
    const buffer = terminal.buffer.active;
    const lines: string[] = [];
    for (let n = 0; n < buffer.length; n++) {
      const line = buffer.getLine(n);
      const text = line?.translateToString(true) ?? "";
      if (line?.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    update(lines.filter(line => line.trim()).slice(-24));
  };
  const onData = new Channel<ArrayBuffer>();
  onData.onmessage = data => { if (!closed) terminal.write(new Uint8Array(data), show); };
  const onExit = new Channel<number>();
  onExit.onmessage = code => {
    if (closed) return;
    id = undefined;
    exit(code === 0);
  };
  const kill = (ptyId: number) => void invoke("pty_kill", { ptyId }).catch(() => {});
  const run = async () => {
    const { cli, backend, serverId } = req;
    const args = loginArgs(cli, backend === "ssh");
    const launch = async () => {
      if (backend !== "ssh") return getTerminalConfig(cli, undefined, args, undefined, backend);
      const server = serverById(serverId);
      if (!server || server.authMethod !== "ssh-key" || !server.sshKeyPath) throw Error("SSH key required");
      const shell = pickExecShell(await ensureRemoteCliShells(server), cli);
      // A login command must never inject an existing OAuth token or
      // invoke the pane's interactive macOS keychain preamble.
      const remote = getSshCommand({
        username: server.username, host: server.host, authMethod: server.authMethod,
        sshKeyPath: server.sshKeyPath, claudeAuth: "none",
      }, cli, undefined, undefined, args, shell);
      remote.args = ["-o", "BatchMode=yes", ...remote.args.map(arg =>
        arg === "StrictHostKeyChecking=no" ? "StrictHostKeyChecking=yes" : arg)];
      return remote;
    };
    const cmd = await launch();
    if (closed) return;
    const pid = await invoke<number>("pty_spawn", {
      command: cmd.command, args: cmd.args, cols: terminal.cols, rows: terminal.rows,
      cwd: null, env: { TERM: "xterm-256color", COLORTERM: "truecolor" }, onData, onExit,
    });
    if (closed) kill(pid);
    else id = pid;
  };
  void run().catch(() => { if (!closed) exit(false); });
  return { write, close: () => {
    if (closed) return;
    closed = true;
    if (id != null) kill(id);
    terminal.dispose();
  } };
}
