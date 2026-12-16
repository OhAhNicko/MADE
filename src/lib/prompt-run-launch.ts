import { useAppStore } from "../store";
import { useUndoCloseStore } from "../store/undoCloseStore";
import type { PaneLeaf, TerminalBackend, TerminalType } from "../types";
import { generateTerminalId, findAllTerminalLeaves } from "./layout-utils";
import { boundSession, ownsSession, sessionBinding } from "./session-ownership";
import { paneSessionScope, sessionInUse } from "./session-dedup";
import { getCachedDistro } from "./wsl-cache";
import { toWslPath } from "./terminal-config";
import { finishPromptSpawn, parkPromptSpawn, planPromptSpawn, promptFolder, type PromptRunLaunch } from "./prompt-run-spawn";

export type { PromptRunLaunch };

function localPane(path: string, cli: TerminalType, backend: TerminalBackend, terminalId?: string) {
  const store = useAppStore.getState();
  for (const tab of store.tabs) {
    if (!tab.layout || tab.serverId || (tab.backend ?? store.terminalBackend) !== backend) continue;
    for (const leaf of findAllTerminalLeaves(tab.layout)) {
      if (terminalId && leaf.terminalId !== terminalId) continue;
      const live = store.terminals[leaf.terminalId];
      if (live?.serverId || (live?.type ?? leaf.terminalType) !== cli) continue;
      const cwd = leaf.cwd ?? live?.workingDir ?? tab.workingDir;
      if (promptFolder(cwd, backend) === promptFolder(path, backend)) return { tab, leaf };
    }
  }
}

function focus(tabId: string, terminalId: string) {
  useAppStore.getState().setActiveTab(tabId);
  requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("made:focus-terminal",
    { detail: { terminalId, takeFocus: true } })));
}

export function hasPromptRunTab(path: string, cli: TerminalType, backend: TerminalBackend) {
  return !!localPane(path, cli, backend);
}

export function focusPromptRun(path: string, cli: TerminalType, backend: TerminalBackend) {
  const pane = localPane(path, cli, backend);
  if (!pane) return;
  focus(pane.tab.id, pane.leaf.terminalId);
  return pane.leaf.terminalId;
}

function open(args: PromptRunLaunch, reopen: boolean) {
  const { cli, backend, path, sourcePath, runId, sessionId } = args;
  const store = useAppStore.getState();
  const scope = paneSessionScope(cli, path, backend);
  const origin = paneSessionScope(cli, sourcePath, backend);
  if (scope === origin) throw new Error("The agent needs a separate worktree folder.");
  if (backend === "wsl") {
    const distro = getCachedDistro();
    const unc = path.replace(/\\/g, "/").match(/^\/\/wsl(?:\.localhost|\$)\/([^/]+)\//i);
    if (unc && unc[1].toLowerCase() !== distro?.toLowerCase())
      throw new Error("The worktree belongs to another WSL distribution.");
  }
  const existing = localPane(path, cli, backend);
  if (existing) {
    if (!reopen) throw new Error("An agent is already open in this worktree.");
    focus(existing.tab.id, existing.leaf.terminalId);
    return { terminalId: existing.leaf.terminalId, forked: false };
  }
  const source = localPane(sourcePath, cli, backend, args.terminalId);
  const plan = planPromptSpawn(args, backend === "wsl" ? toWslPath(path) : path,
    !reopen && source ? boundSession(source.leaf, origin) : undefined);
  const terminalId = generateTerminalId();
  const leaf: PaneLeaf = { type: "terminal", id: "prompt-run-" + runId, terminalId, terminalType: cli,
    cwd: path, renderer: source?.leaf.renderer };
  // A saved run may refer to a session that was moved or deleted. Only
  // resume an exact child binding. A different conversation is handled by
  // the queue's normal confirmation flow.
  if (reopen && sessionId) {
    const sessions = store.projectSessions[path.replace(/\\/g, "/")] ?? [];
    if (sessions.some(s => s.id === sessionId && s.type === cli && ownsSession(s, scope))) {
      if (sessionInUse(sessionId, terminalId)) throw new Error("This conversation is open in another pane.");
      leaf.sessionResumeId = sessionId;
      leaf.sessionBinding = sessionBinding(scope, sessionId);
    }
  }
  parkPromptSpawn(terminalId, plan);
  store.addTerminal(terminalId, cli, path);
  const tabId = store.addTabWithLayout("Prompt list · " + runId.slice(0, 8), path, leaf, undefined, {backend});
  focus(tabId, terminalId);
  return { terminalId, forked: !!plan.forkArgs.length };
}

export function launchPromptRun(args: PromptRunLaunch) {
  return open(args, false);
}

export function reopenPromptRun(args: PromptRunLaunch) {
  return open(args, true);
}

/** Call only after a confirmed discard removed the managed worktree.
 * Never close a tab containing additional tools, terminals or user work. */
export function closePromptRun(path: string, cli: TerminalType, backend: TerminalBackend) {
  const pane = localPane(path, cli, backend);
  if (!pane) return false;
  const { tab, leaf } = pane;
  const store = useAppStore.getState();
  if (tab.isPinned || tab.layout !== leaf || !leaf.id.startsWith("prompt-run-") ||
      store.tabs.some(other => other !== tab && other.id === tab.id) ||
      promptFolder(tab.workingDir, backend) !== promptFolder(path, backend) ||
      store.devServers.some(server => server.tabId === tab.id)) return false;
  const previous = useUndoCloseStore.getState().lastClosed;
  store.removeTab(tab.id);
  // Undo must not relaunch a deleted path. Preserve the previous entry.
  if (previous) useUndoCloseStore.getState().setLastClosed(previous);
  else useUndoCloseStore.getState().clear();
  finishPromptSpawn(leaf.terminalId);
  store.removeTerminal(leaf.terminalId);
  return true;
}
