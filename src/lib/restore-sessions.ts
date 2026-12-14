import type { PaneLayout, PaneLeaf, RemoteServer, Tab, TerminalBackend } from "../types";
import type { RecentProject } from "../store/recentProjectsSlice";
import { boundSession, sessionBinding, sessionScope, validSessionId } from "./session-ownership.ts";
import { isJiraVirtualDir } from "./jira-virtual-dir.ts";

export function isSystemTab(tab: Tab) {
  return !!(tab.isDevServerTab || tab.isServersTab || tab.isKanbanTab || tab.isSettingsTab);
}

export function tabsToRestore(tabs: Tab[], enabled = true) {
  return enabled ? tabs : tabs.filter(tab => tab.isPinned || isSystemTab(tab));
}

type Target = Pick<Tab, "workingDir" | "backend" | "serverId">;
interface Environment {
  terminalBackend: TerminalBackend;
  projectsDir?: string;
  wslDistro?: string | null;
  servers: RemoteServer[];
  toWslPath: (path: string) => string;
}

// Hydration runs before useAppStore exists. Compare all known launch fields
// against the decoded store. Only Workspace can check the resolved default
// WSL distro or a virtual Jira tab's fallback home before actually launching.
function matches(scope: string, leaf: PaneLeaf, target: Target, env: Environment) {
  const cli = leaf.terminalType;
  if (cli !== "claude" && cli !== "codex" && cli !== "agy") return false;
  const backend = target.serverId ? "ssh" : target.backend ?? env.terminalBackend;
  const path = leaf.cwd ?? target.workingDir;
  let cwd = isJiraVirtualDir(path) ? env.projectsDir?.trim() : path;
  let host = "";
  if (backend === "ssh") {
    const server = env.servers.find(s => s.id === target.serverId);
    if (!server) return false;
    host = JSON.stringify([server.id, server.host, server.username]);
  }
  if (backend === "wsl") host = env.wslDistro ?? "";
  if (!cwd || (backend === "wsl" && !host)) {
    let saved: unknown;
    try { saved = JSON.parse(scope); } catch { return false; }
    if (!Array.isArray(saved) || typeof saved[2] !== "string" || typeof saved[3] !== "string") return false;
    if (backend === "wsl" && !host) host = saved[2];
    if (!cwd && isJiraVirtualDir(path)) cwd = saved[3];
  }
  if (!cwd) return false;
  if (backend === "wsl") cwd = env.toWslPath(cwd) || cwd;
  return sessionScope(cli, backend, cwd, host) === scope;
}

// Only mutate newly decoded layouts. A stale copy must not reserve an id
// before the pane with the correct target. Recent layouts get their own set.
export function restoreLayout(
  node: PaneLayout | null | undefined, target: Target | null, env: Environment, taken = new Set<string>(),
) {
  if (!node) return;
  if (node.type === "split") {
    for (const child of node.children) restoreLayout(child, target, env, taken);
    return;
  }
  if (node.type !== "terminal") return;
  const pending = node.sessionPending;
  const binding = node.sessionBinding;
  if (!pending && target && typeof binding === "string") {
    const scope = binding.slice(0, binding.lastIndexOf(":"));
    if (boundSession(node, scope) && matches(scope, node, target, env) && !taken.has(binding)) {
      taken.add(binding);
      return;
    }
  }
  // An in-flight switch supersedes the old UUID, even if revalidation fails.
  delete node.sessionResumeId;
  delete node.sessionBinding;
  if (pending) {
    const { prefix, scope, switching } = pending;
    const valid = (node.terminalType === "codex" && typeof prefix === "string" &&
      prefix.length === 29 && validSessionId(prefix + "0000000")) || validSessionId(prefix);
    if (!target || !valid || typeof switching !== "boolean" || typeof scope !== "string" ||
        !matches(scope, node, target, env) || taken.has(sessionBinding(scope, prefix))) {
      delete node.sessionPending;
    } else taken.add(sessionBinding(scope, prefix));
  }
}

export function captureRecentLayouts(projects: RecentProject[], tabs: Tab[], activeId?: string) {
  const key = (path: string, serverId?: string) => JSON.stringify([path.replace(/\\/g, "/"), serverId]);
  const chosen = new Map<string, Tab>();
  for (const tab of tabs) {
    if (isSystemTab(tab) || !tab.workingDir || !tab.layout) continue;
    const project = key(tab.workingDir, tab.serverId);
    if (!activeId || chosen.get(project)?.id !== activeId) chosen.set(project, tab);
  }
  if (!chosen.size) return projects;
  return projects.map(project => {
    const tab = chosen.get(key(project.path, project.serverId));
    if (!tab?.layout) return project;
    return {
      ...project, lastLayout: tab.layout,
      preferredBackend: project.preferredBackend ?? (tab.serverId ? undefined : tab.backend),
    };
  });
}
