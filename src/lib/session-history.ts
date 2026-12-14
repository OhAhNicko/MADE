import type { AiCli } from "./cli-catalog";
import type { TerminalBackend } from "../types";

/** Only a standalone v2 command belongs to MADE. Explicit CLI targets
 * and mentions in a longer prompt must still reach the agent. */
export function isHistoryCommand(text: string, chat: boolean, ticketPane?: boolean) {
  return chat && !ticketPane && text.trim().toLowerCase() === "/resume";
}

export type HistoryScope = "workspace" | "project" | "all";
export interface HistorySource {
  terminalId: string;
  cli: AiCli;
  cwd: string;
  backend: TerminalBackend;
  serverId?: string;
}
export interface HistorySummary {
  preview?: string;
  previewRole?: "user" | "assistant" | null;
  model?: string | null;
  messageCount?: number | null;
  modifiedMs?: number | null;
  transcriptStatus?: "available" | "missing" | "empty" | "unreadable";
}
export interface HistoryRow extends HistorySummary {
  key: string;
  id: string;
  cli: AiCli;
  cwd: string;
  title: string;
  registryPath?: string;
  group: string;
  external: boolean;
  current?: boolean;
  open?: boolean;
}
export interface HistoryPayload {
  history: true;
  target: string;
  scope: HistoryScope;
  rows: HistoryRow[];
  busy: boolean;
  external: boolean;
  loading: boolean;
  notice: string;
  restore: boolean;
  confirmKey?: string;
  confirmRunning?: boolean;
}

export function historyPath(path: string, backend: TerminalBackend) {
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return backend === "windows" ? clean.toLowerCase() : clean;
}

export function includesProject(scope: HistoryScope, candidate: string, workspace: string, project: string) {
  if (scope === "all" || candidate === workspace) return true;
  return scope === "project" && !!project && (candidate === project || candidate.startsWith(project + "/"));
}

export function historyAction(current: HistorySource, row: HistoryRow) {
  if (row.open || row.current) return "focus";
  if (current.cli === row.cli && historyPath(current.cwd, current.backend) === historyPath(row.cwd, current.backend)) {
    return "replace";
  }
  return "new";
}

export function filterHistory(rows: HistoryRow[], query: string, cli: string, byName: boolean) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return rows.filter(row => {
    if (cli && row.cli !== cli) return false;
    const text = [row.title, row.preview, row.model, row.group, row.cwd, row.cli].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  }).sort((a, b) => byName ? a.title.localeCompare(b.title)
    : (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0) || a.title.localeCompare(b.title));
}
