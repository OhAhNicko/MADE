import type { Project, SentPrompt } from "./prompt-library.ts";

export const SENT_LIMIT = 500;
// Zero is stored as a number so Unlimited survives JSON and IndexedDB.
export const SENT_LIMITS = [50, 100, 250, SENT_LIMIT, 1000, 0] as const;
export class HistoryChanged extends Error {}
export type HistoryProject = { project: Project | null; count: number };
export interface HistoryState {
  projects: HistoryProject[];
  limit: number;
  migrated: boolean;
  historyVersion: number;
}
export interface SentQuery {
  scope?: string;
  query?: string;
  day?: string;
  agent?: string;
  session?: { terminalId: string; sessionId?: string };
  after?: string;
  take?: number;
  signal?: AbortSignal;
}
export type SentPage = { rows: SentPrompt[]; after?: string };
export type HistoryAction =
  | { kind: "migrate"; rows: SentPrompt[] }
  | { kind: "record"; row: SentPrompt }
  | { kind: "remove"; ids: string[] }
  | { kind: "clear"; scope?: string; approvedCount?: number; version?: number }
  | { kind: "limit"; limit: number; approvedCount: number; version?: number };

export function emptyHistory(): HistoryState {
  return { projects: [], limit: SENT_LIMIT, migrated: false, historyVersion: 0 };
}

// The same local folder can be opened through Windows or /mnt in WSL.
// Preserve case on Linux and keep remote paths scoped to their exact host.
export function projectKey(project: Project | null) {
  if (!project) return "global";
  let path = project.path;
  if (!project.serverId) {
    path = path.replace(/\\/g, "/").replace(/^\/mnt\/([a-zA-Z])(?=\/|$)/, "$1:");
    const wsl = /^\/\/(?:\?\/UNC\/)?wsl(?:\$|\.localhost)\/([^/]+)(\/.*)?$/i.exec(path);
    if (wsl) path = "//wsl.localhost/" + wsl[1].toLowerCase() + (wsl[2] ?? "");
    else if (/^[A-Za-z]:|^\/\//.test(path)) path = path.toLowerCase();
  }
  path = path.replace(/\/+$/, "") || "/";
  return JSON.stringify([project.serverId ?? null, path]);
}

interface Access {
  get(id: string): Promise<SentPrompt | undefined>;
  add(row: SentPrompt): Promise<void>;
  remove(id: string): Promise<void>;
  oldest(scope: string, count: number): Promise<string[]>;
  clear(): Promise<void>;
}

// All reads and writes in a mutation share a single transaction, including
// the saved limit and project counts. Reject a stale cleanup confirmation.
export async function mutateHistory(state: HistoryState, action: HistoryAction, access: Access): Promise<HistoryState> {
  const projects = new Map(state.projects.map(p => [projectKey(p.project), { ...p }]));
  let { limit, migrated } = state;
  function verify(count: number, approved?: number) {
    if ((approved !== undefined && count !== approved) ||
        (count && "version" in action && action.version !== undefined && action.version !== state.historyVersion))
      throw new HistoryChanged("History changed. Review the new count and try again.");
  }
  async function prune(scope: string, bucket: HistoryProject, keep: number) {
    const n = Math.max(0, bucket.count - keep);
    if (!n) return;
    const ids = await access.oldest(scope, n);
    if (ids.length !== n) throw new Error("Prompt history counts are out of date. Reopen MADE.");
    for (let i = 0; i < ids.length; i += 256)
      await Promise.all(ids.slice(i, i + 256).map(id => access.remove(id)));
    bucket.count -= n;
  }
  switch (action.kind) {
    case "migrate":
    case "record": {
      if (action.kind === "migrate") {
        if (migrated) return state;
        migrated = true;
      }
      const rows = action.kind === "record" ? [action.row] : [...action.rows].reverse();
      for (const row of rows) {
        if (await access.get(row.id)) {
          if (action.kind === "record") return state;
          continue;
        }
        const scope = projectKey(row.project);
        const bucket = projects.get(scope) ?? { project: row.project, count: 0 };
        await access.add(row);
        bucket.count++;
        projects.set(scope, bucket);
        if (limit) await prune(scope, bucket, limit);
      }
      break;
    }
    case "limit": {
      if (!SENT_LIMITS.some(value => value === action.limit)) throw new Error("Choose a supported history limit.");
      limit = action.limit;
      const excess = limit ? state.projects.reduce((sum,p) => sum + Math.max(0, p.count - limit), 0) : 0;
      verify(excess, action.approvedCount);
      if (limit === state.limit && !excess) return state;
      if (excess) for (const [scope, bucket] of projects) await prune(scope, bucket, limit);
      break;
    }
    case "clear": {
      if (!action.scope || action.scope === "*") {
        verify(state.projects.reduce((n,p) => n + p.count, 0), action.approvedCount);
        await access.clear();
        projects.clear();
        migrated = true;
      } else {
        const bucket = projects.get(action.scope);
        verify(bucket?.count ?? 0, action.approvedCount);
        if (bucket) await prune(action.scope, bucket, 0);
      }
      break;
    }
    case "remove": {
      const ids = [...new Set(action.ids)];
      for (let i = 0; i < ids.length; i += 128) {
        await Promise.all(ids.slice(i, i + 128).map(async id => {
          const row = await access.get(id);
          if (!row) return;
          const bucket = projects.get(projectKey(row.project));
          if (bucket) bucket.count--;
          await access.remove(id);
        }));
      }
      break;
    }
  }
  return { migrated, limit, projects: [...projects.values()].filter(p => p.count > 0),
    historyVersion: state.historyVersion + 1 };
}

// Small, separate bit sets for one-, two- and three-character sequences
// reject most misses before the full prompt is read, even while typing.
// Collisions are harmless because candidates are always checked exactly.
export function historySignature(text: string) {
  const bits = new Uint32Array(84);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bits[(code & 127) >>> 5] |= 1 << (code & 31);
    if (!i) continue;
    const pair = text.charCodeAt(i - 1) * 65599 + code;
    bits[4 + ((pair & 511) >>> 5)] |= 1 << (pair & 31);
    if (i < 2) continue;
    const hash = Math.imul(text.charCodeAt(i-2) * 65599 + text.charCodeAt(i-1), 65599) + code;
    const bit = (hash ^ (hash >>> 11)) & 2047;
    bits[20 + (bit >>> 5)] |= 1 << (bit & 31);
  }
  return bits;
}

export function mightContain(haystack: Uint32Array, needle: Uint32Array) {
  for (let i = 0; i < needle.length; i++) {
    if ((haystack[i] & needle[i]) !== (needle[i] | 0)) return false;
  }
  return true;
}
