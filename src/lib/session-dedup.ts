import type { AgyReading } from "./agy-meter";
import type { TerminalBackend, TerminalType } from "../types";
import { useAppStore } from "../store";
import { toWslPath } from "./terminal-config";
import { getCachedDistro } from "./wsl-cache";
import { readSessionsIndex } from "./sessions-index";
import { addSessionTitleArgs, liveSessionIds, sessionScope, watchSessionTitle } from "./session-ownership";

export function paneSessionScope(cli: TerminalType, cwd: string, backend?: TerminalBackend, serverId?: string) {
  const state = useAppStore.getState();
  const target = serverId ? "ssh" : backend ?? state.terminalBackend ?? "wsl";
  const server = serverId ? state.servers.find(s => s.id === serverId) : undefined;
  const host = serverId ? JSON.stringify([serverId, server?.host, server?.username])
    : target === "wsl" ? getCachedDistro() ?? "" : "";
  return sessionScope(cli, target, target === "wsl" ? toWslPath(cwd) || cwd : cwd, host);
}

// Layout updates are synchronous. Unlike a global set of past claims this
// releases an id on pane close/switch, including across renderer changes.
export function sessionInUse(id: string, except: string) {
  return liveSessionIds(useAppStore.getState().tabs, except).has(id);
}

export function trackNewSession(
  cli: TerminalType, cwd: string, backend: TerminalBackend, serverId: string | undefined,
  args: string[], assign: (id: string) => void,
  report?: (sample: AgyReading) => void, resumeId?: string,
) {
  if (cli !== "agy" && (cli !== "codex" || resumeId)) return;
  const target = serverId ? "ssh" : backend;
  const project = target === "wsl" ? toWslPath(cwd) : cwd;
  if (!project && cli !== "agy") return;
  const scope = paneSessionScope(cli, cwd, target, serverId);
  const marker = "made-" + crypto.randomUUID().slice(0, 8) + "-";
  addSessionTitleArgs(cli, target, args, marker);
  return watchSessionTitle(cli, marker,
    prefix => project ? readSessionsIndex(project, target, serverId, cli, cli === "codex" ? prefix : undefined)
      : Promise.resolve([]),
    id => { if (paneSessionScope(cli, cwd, target, serverId) === scope) assign(id); },
    serverId ? 5000 : 1500,
    cli === "agy" && report ? sample => {
      if (paneSessionScope(cli, cwd, target, serverId) === scope) report(sample);
    } : undefined,
    resumeId,
  );
}
