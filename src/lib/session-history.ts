import type { AiCli } from "./cli-catalog";
import type { TerminalBackend } from "../types";
import { automaticSessionTitle } from "./session-title.ts";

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
  promptListId?: string | null;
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
  customTitle?: boolean;
  registryPath?: string;
  group: string;
  external: boolean;
  current?: boolean;
  open?: boolean;
}
export interface HistoryPayload {
  history: true;
  fromComposer: boolean;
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

/** Anchor is either the complete composer or the header's Resume button.
 * Shrink to fit short windows before covering the trigger. */
export function historyPanelBounds(
  anchor: { x: number; y: number; width: number; height: number },
  fromComposer: boolean, viewportWidth: number, viewportHeight: number,
) {
  const edge = 10;
  const gap = 8;
  const preferredWidth = fromComposer ? Math.max(300, anchor.width) : 552;
  const width = Math.min(552, preferredWidth, Math.max(0, viewportWidth - edge * 2));
  const above = anchor.y - gap - edge;
  const below = viewportHeight - edge - (anchor.y + anchor.height + gap);
  const placeAbove = fromComposer ? above >= 320 || above >= below : below < 320 && above > below;
  const height = Math.min(644, Math.max(0, viewportHeight - edge * 2), Math.max(280, placeAbove ? above : below));
  const x = fromComposer ? anchor.x + (anchor.width - width) / 2 : anchor.x;
  const y = placeAbove ? anchor.y - height - gap : anchor.y + anchor.height + gap;
  return {
    left: Math.max(edge, Math.min(x, viewportWidth - edge - width)),
    top: Math.max(edge, Math.min(y, viewportHeight - edge - height)),
    width, height,
  };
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

// Titles change independently of the transcript. A background name poll
// must not discard previews or cause a new directory scan.
export function historyTitle(row: HistoryRow, registered?: HistoryRow, renamed?: string) {
  if (renamed) return renamed;
  if (row.customTitle) return row.title;
  return automaticSessionTitle(registered?.title ?? row.title, row.promptListId);
}

export function historyMembership(verified: ReadonlyMap<string, HistoryRow>, paths: ReadonlyMap<string, string>, external: boolean) {
  return JSON.stringify([Array.from(verified.keys()).sort(), external ? Array.from(paths.keys()).sort() : []]);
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
