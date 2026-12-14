import { invoke } from "@tauri-apps/api/core";
import { addClaudeSessionMarker } from "./claude-session-marker";
import { sessionStillExists } from "./session-exists";
import type { PaneSessionUpdate, PendingSession, SessionIndexEntry } from "../types";
import type { AgyReading } from "./agy-meter";
import type { TerminalBackend, TerminalType } from "../types";
import { useAppStore } from "../store";
import { toWslPath } from "./terminal-config";
import { getCachedDistro } from "./wsl-cache";
import { readSessionsIndex } from "./sessions-index";
import { addSessionTitleArgs, liveSessionIds, sessionScope, watchSessionTitle, resolveSessionPrefix, validSessionId } from "./session-ownership";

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


function exact(id: string): SessionIndexEntry[] {
  return [{ sessionId: id, isSidechain: false, summary: "", customTitle: "", firstPrompt: "",
    messageCount: 0, created: "", modified: "", gitBranch: "" }];
}

async function lookup(cli: TerminalType, cwd: string, backend: TerminalBackend,
  serverId: string | undefined, prefix: string, switching: boolean) {
  if (cli === "claude") {
    return validSessionId(prefix) && await sessionStillExists(cli, prefix, cwd, backend, serverId, "switch")
      ? exact(prefix) : [];
  }
  const project = backend === "wsl" ? toWslPath(cwd) : cwd;
  if (!project) return [];
  return readSessionsIndex(project, backend, serverId, cli, cli === "codex" ? prefix : undefined, switching);
}

/** Shutdown may have raced the first write to the CLI index. Only the exact
 * title evidence from this saved pane can authorize a retry at next launch. */
export async function recoverSession(pending: PendingSession, cli: TerminalType, cwd: string,
  backend: TerminalBackend, serverId?: string) {
  const target = serverId ? "ssh" : backend;
  const matches = () => paneSessionScope(cli, cwd, target, serverId) === pending.scope;
  if (!matches() || !["codex", "claude", "agy"].includes(cli)) return;
  const rows = await lookup(cli, cwd, target, serverId, pending.prefix, pending.switching);
  if (matches()) return resolveSessionPrefix(pending.prefix, rows);
}

export function trackNewSession(
  cli: TerminalType, cwd: string, backend: TerminalBackend, serverId: string | undefined,
  args: string[], assign: PaneSessionUpdate,
  report?: (sample: AgyReading) => void, resumeId?: string, probe?: string,
) {
  if (cli !== "codex" && cli !== "agy" && cli !== "claude") return;
  const target = serverId ? "ssh" : backend;
  const scope = paneSessionScope(cli, cwd, target, serverId);
  const marker = "made-" + crypto.randomUUID().slice(0, 8) + "-";
  if (cli === "claude") addClaudeSessionMarker(target, args, marker);
  else addSessionTitleArgs(cli, target, args, marker);

  let stopped = false;
  let revision = 0;
  let confirmed = resumeId;
  let observed: string | undefined;
  let conflict: string | undefined;
  const current = () => !stopped && paneSessionScope(cli, cwd, target, serverId) === scope;
  const watcher = watchSessionTitle(cli, marker,
    (prefix, switching) => lookup(cli, cwd, target, serverId, prefix, switching),
    (id, switching) => {
      revision++;
      conflict = undefined;
      confirmed = id;
      observed = undefined;
      if (current()) assign(id, switching);
    },
    serverId ? 5000 : 1250,
    cli === "agy" && report ? sample => { if (current()) report(sample); } : undefined,
    resumeId,
    (prefix, switching) => {
      revision++;
      conflict = undefined;
      observed = prefix;
      if (current()) assign("", switching, { prefix, scope, switching });
    },
  );

  // ConPTY can omit or coalesce title changes. On Linux the tagged Codex
  // process can prove its identity with its own open rollout. A stale
  // response must never replace a newer title. No polling of idle panes.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probing = false;
  let next = 0;
  const projectPath = backend === "wsl" ? toWslPath(cwd) : cwd;
  function scheduleProbe() {
    if (!probe || !projectPath || stopped || timer || probing) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (!current()) return;
      probing = true;
      const before = revision;
      let followUp = false;
      try {
        const id = await invoke<string | null>("codex_pane_identity", {
          backend, projectPath, probe, distro: backend === "wsl" ? getCachedDistro() : null,
        });
        if (!current() || before !== revision || !validSessionId(id) || (id === confirmed && !observed)) return;
        // The old file can remain open briefly after a title change.
        // Confirm a conflict twice in the same revision before accepting it.
        if (observed && !id.startsWith(observed) && id !== conflict) {
          conflict = id;
          followUp = true;
          return;
        }
        watcher.verifyDescriptor(id);
      } catch {
        // The title path remains available on systems without /proc.
      } finally {
        probing = false;
        next = Date.now() + (confirmed && !observed ? 15000 : 2500);
        if (!stopped && followUp && before === revision) {
          // A single follow-up even if the TUI has finished drawing.
          scheduleProbe();
        }
      }
    }, Math.max(confirmed && !observed ? 1500 : 600, next - Date.now()));
  }
  return {
    feed(bytes: Uint8Array) {
      watcher.feed(bytes);
      scheduleProbe();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      watcher.stop();
    },
  };
}
