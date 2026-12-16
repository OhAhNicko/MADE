import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../store";
import { AI_CLIS, isAiCli, type AiCli } from "./cli-catalog";
import { findAllTerminalLeaves, generatePaneId, generateTerminalId } from "./layout-utils";
import { paneSessionScope } from "./session-dedup";
import { ownsSession, sessionBinding, validSessionId } from "./session-ownership";
import { readSessionsIndex } from "./sessions-index";
import { historyPath, includesProject, type HistoryRow, type HistoryScope, type HistorySource, type HistorySummary } from "./session-history";
import { toWslPath } from "./terminal-config";
import { getCachedDistro } from "./wsl-cache";
import type { PaneLeaf, ProjectSession } from "../types";
import { automaticSessionTitle } from "./session-title";

export function historyLocation(source: HistorySource, cwd: string) {
  return source.backend === "wsl" ? toWslPath(cwd) : cwd;
}

export function historyBinding(source: HistorySource, cli: AiCli, cwd: string) {
  return paneSessionScope(cli, cwd, source.backend, source.serverId);
}

export function openHistoryRows() {
  const open = new Map<string, { tabId: string; terminalId: string }>();
  for (const tab of useAppStore.getState().tabs) {
    if (!tab.layout) continue;
    for (const leaf of findAllTerminalLeaves(tab.layout)) {
      if (leaf.sessionBinding && leaf.sessionResumeId) {
        open.set(leaf.sessionBinding, { tabId: tab.id, terminalId: leaf.terminalId });
      }
    }
  }
  return open;
}

/** All is scoped to the current host and its known MADE projects. Never
 * contact another server or query external history just by opening History. */
export function historyCatalog(
  source: HistorySource, scope: HistoryScope, registry: Record<string, ProjectSession[]>,
) {
  const store = useAppStore.getState();
  const normalize = (cwd: string) => historyPath(historyLocation(source, cwd), source.backend);
  const workspace = normalize(source.cwd);
  const tab = store.tabs.find(t => t.layout && findAllTerminalLeaves(t.layout).some(l => l.terminalId === source.terminalId));
  const project = normalize(tab?.workingDir || source.cwd);
  const paths = new Map<string, string>();
  const add = (path?: string) => {
    if (!path || path.startsWith("jira://")) return;
    const key = normalize(path);
    if (!key || paths.has(key) || !includesProject(scope, key, workspace, project)) return;
    if (source.backend === "windows" && !/^[a-z]:\//i.test(key)) return;
    if (source.backend !== "windows" && !key.startsWith("/")) return;
    paths.set(key, path);
  };
  add(source.cwd);
  for (const t of store.tabs) {
    if (t.serverId !== source.serverId || (!source.serverId && (t.backend ?? store.terminalBackend) !== source.backend)) continue;
    add(t.workingDir);
    if (t.layout) findAllTerminalLeaves(t.layout).forEach(l => add(l.cwd));
  }
  for (const p of store.recentProjects) {
    if (p.serverId !== source.serverId || (!source.serverId && p.preferredBackend && p.preferredBackend !== source.backend)) continue;
    add(p.path);
    if (p.lastLayout) findAllTerminalLeaves(p.lastLayout).forEach(l => add(l.cwd));
  }
  const verified = new Map<string, HistoryRow>();
  const names = new Map<string, string>();
  const group = (dir: string) => dir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || dir;
  for (const [dir, sessions] of Object.entries(registry)) {
    for (const row of sessions) {
      if (!isAiCli(row.type) || row.archived || row.ticket) continue;
      const path = row.cwd || dir;
      const own = historyBinding(source, row.type, path);
      if (row.isRenamed && row.name) names.set(sessionBinding(own, row.id), row.name);
      if (!ownsSession(row, own)) continue;
      add(path);
      const cwd = paths.get(normalize(path));
      if (!cwd) continue;
      const key = sessionBinding(own, row.id);
      verified.set(key, { key, id: row.id, cli: row.type, title: row.name || "", cwd, registryPath: dir,
        group: group(cwd), modifiedMs: row.createdAt, external: false });
    }
  }
  return { paths, verified, names, group };
}

export async function readHistory(
  source: HistorySource, catalog: ReturnType<typeof historyCatalog>, external: boolean,
  active: () => boolean, publish: (rows: HistoryRow[]) => void,
) {
  const { paths, verified, names, group } = catalog;
  // Metadata belongs to this read, never to the live registry projection.
  const rows = external ? new Map<string, HistoryRow>() : new Map(verified);
  const post = () => { if (active()) publish(Array.from(rows.values())); };
  post();
  const targets = Array.from(paths.values()).flatMap(cwd => AI_CLIS.map(cli => ({ cli, cwd })));
  targets.sort((a,b) => Number(b.cli === source.cli) - Number(a.cli === source.cli));
  async function load(cli: AiCli, cwd: string) {
    const own = historyBinding(source, cli, cwd);
    const projectPath = historyLocation(source, cwd);
    if (external) {
      const entries = await readSessionsIndex(projectPath, source.backend, source.serverId, cli);
      if (!active()) return;
      for (const entry of entries) {
        if (entry.isSidechain || !validSessionId(entry.sessionId)) continue;
        const key = sessionBinding(own, entry.sessionId);
        if (verified.has(key)) continue;
        rows.set(key, {
          key, cli, cwd, group: group(cwd), id: entry.sessionId, external: true,
          title: names.get(key) || entry.customTitle || automaticSessionTitle(entry.summary || entry.firstPrompt || ""),
          customTitle: !!(names.get(key) || entry.customTitle),
          modifiedMs: entry.updatedMs || Date.parse(entry.modified) || undefined,
          preview: entry.firstPrompt, previewRole: "user", messageCount: entry.messageCount || null,
        });
      }
      post();
    }
    if (source.backend === "ssh") return;
    const groupRows = Array.from(rows.values()).filter(r => r.cwd === cwd && r.cli === cli)
      .sort((a,b) => (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0));
    // Show the most recent previews promptly, even if an old session
    // contains hundreds of megabytes of tool output.
    for (let at = 0; active() && at < groupRows.length;) {
      const sessionIds = groupRows.slice(at, at + (at ? 12 : 3)).map(r => r.id);
      at += sessionIds.length;
      const metadata = await invoke<(HistorySummary & { sessionId: string })[]>("composer_session_summaries", {
        cli, backend: source.backend, projectPath, distro: getCachedDistro(), sessionIds,
      }).catch(() => []);
      if (!active()) return;
      for (const data of metadata ?? []) {
        const key = sessionBinding(own, data.sessionId);
        const row = rows.get(key);
        if (!row) continue;
        rows.set(key, { ...row, ...data, modifiedMs: data.modifiedMs || row.modifiedMs,
          preview: data.preview || row.preview, previewRole: data.previewRole || row.previewRole });
      }
      post();
    }
  }
  async function worker() {
    while (active()) {
      const task = targets.shift();
      if (!task) return;
      await load(task.cli, task.cwd);
    }
  }
  await Promise.all([worker(), worker()]);
}

function focusTab(tabId: string, terminalId: string) {
  useAppStore.getState().setActiveTab(tabId);
  requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("made:focus-terminal",
    { detail: { terminalId, takeFocus: true } })));
}

export function focusExisting(key: string) {
  const match = openHistoryRows().get(key);
  if (!match) return false;
  focusTab(match.tabId, match.terminalId);
  return true;
}

export function launchHistoryPane(source: HistorySource, row: HistoryRow) {
  const store = useAppStore.getState();
  const { backend, serverId } = source;
  const terminalId = generateTerminalId();
  const leaf: PaneLeaf = { type: "terminal", id: generatePaneId(), terminalId, terminalType: row.cli,
    cwd: row.cwd, sessionBinding: row.key, sessionResumeId: row.id };
  const path = historyLocation(source, row.cwd);
  const tab = store.tabs.find(t => !t.isJiraProject && t.serverId === serverId &&
    (serverId || (t.backend ?? store.terminalBackend) === backend) &&
    historyLocation(source, t.workingDir) === path);
  if (tab?.isHibernated) store.wakeTab(tab.id);
  const live = useAppStore.getState().tabs.find(t => t.id === tab?.id);
  store.addTerminal(terminalId, row.cli, row.cwd, serverId);
  if (live) {
    store.updateTabLayout(live.id, live.layout ? {
      type: "split", id: generatePaneId(), direction: "horizontal", children: [live.layout, leaf], sizes: [50, 50],
    } : leaf);
    focusTab(live.id, terminalId);
  } else {
    const tabId = store.addTabWithLayout(row.group, row.cwd, leaf, serverId, { backend });
    focusTab(tabId, terminalId);
  }
}
