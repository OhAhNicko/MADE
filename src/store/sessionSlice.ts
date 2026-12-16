import { ownsSession } from "../lib/session-ownership.ts";
import { automaticSessionTitle } from "../lib/session-title.ts";
import type { StateCreator } from "zustand";
import type { ProjectSession, TerminalType } from "../types";

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * One comparable form for a directory that different layers spell differently:
 * panes register under the Windows path (`C:\Users\x\p`), while anything that
 * talks to Claude uses the WSL one (`/mnt/c/Users/x/p`).
 */
function canonicalPath(p: string): string {
  const s = p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const m = s.match(/^\/mnt\/([a-z])\/(.*)$/);
  return m ? `${m[1]}:/${m[2]}` : s;
}

export interface SessionSlice {
  /** Migration-only metadata. These sessions cannot be launched. */
  retiredSessions?: Record<string, unknown[]>;
  antigravityProbed?: boolean;
  projectSessions: Record<string, ProjectSession[]>;

  registerProjectSession: (projectPath: string, session: ProjectSession) => void;
  renameProjectSession: (projectPath: string, sessionId: string, newName: string) => void;
  /** Jira: adopt a CLI-side title change (sessions-index `customTitle`) into
   *  the row name. No-op unless the CLI title differs from the last-synced
   *  snapshot — see `ProjectSession.cliTitle`. With `snapshotOnly` the
   *  snapshot advances but the row name is left alone — used while a ticket
   *  has duplicates, where CLI→row adoption is off (single-pane tickets only
   *  for now) but the snapshot must not go stale for after the collapse. */
  adoptCliSessionTitle: (
    projectPath: string,
    sessionId: string,
    cliTitle: string,
    snapshotOnly?: boolean,
  ) => void;
  /** Jira: fold the lone survivor of a collapsed duplicate group back into a
   *  regular row (drops the instance number so future duplicates restart at
   *  #2 and the pane key returns to the base ticket). */
  clearTicketInstance: (projectPath: string, sessionId: string) => void;
  removeProjectSession: (projectPath: string, sessionId: string) => void;
  /** Jira: move a ticket row to/from the archived rail section. */
  setProjectSessionArchived: (projectPath: string, sessionId: string, archived: boolean) => void;
  updateProjectSessionAutoName: (projectPath: string, sessionId: string, name: string) => void;
  pruneProjectSessions: (projectPath: string, liveIds: string[], minAgeMs: number, scope: string) => void;
  getProjectSessionsByType: (projectPath: string, type: TerminalType) => ProjectSession[];
}

export const createSessionSlice: StateCreator<
  SessionSlice,
  [],
  [],
  SessionSlice
> = (set, get) => ({
  projectSessions: {},

  registerProjectSession: (projectPath, session) => {
    const key = normalizePath(projectPath);
    set((state) => {
      const existing = state.projectSessions[key] ?? [];
      const idx = existing.findIndex((s) => s.id === session.id);
      if (idx >= 0) {
        // A renderer remount may re-register the same id with a blank name.
        const prev = existing[idx];
        if (prev.isRenamed && !session.madeBinding) return state;
        const updated = [...existing];
        updated[idx] = prev.isRenamed
          ? { ...prev, madeBinding: session.madeBinding }
          : { ...prev, ...session, name: session.name || prev.name, createdAt: prev.createdAt };
        return { projectSessions: { ...state.projectSessions, [key]: updated } };
      }
      return { projectSessions: { ...state.projectSessions, [key]: [...existing, session] } };
    });
  },

  renameProjectSession: (projectPath, sessionId, newName) => {
    const key = normalizePath(projectPath);
    set((state) => {
      const existing = state.projectSessions[key];
      if (!existing) return state;
      return {
        projectSessions: {
          ...state.projectSessions,
          [key]: existing.map((s) =>
            s.id === sessionId ? { ...s, name: newName, isRenamed: true } : s
          ),
        },
      };
    });
  },

  adoptCliSessionTitle: (projectPath, sessionId, cliTitle, snapshotOnly) => {
    const key = normalizePath(projectPath);
    set((state) => {
      const existing = state.projectSessions[key];
      const s = existing?.find((x) => x.id === sessionId);
      // Adopt only a CHANGED CLI title. An unchanged one means any name
      // difference is a MADE-side rename the CLI simply hasn't received yet
      // (it will, via --name on the pane's next launch) — never clobber it.
      if (!existing || !s || s.cliTitle === cliTitle) return state;
      return {
        projectSessions: {
          ...state.projectSessions,
          [key]: existing.map((x) =>
            x.id === sessionId
              ? snapshotOnly
                ? { ...x, cliTitle }
                : { ...x, cliTitle, name: cliTitle, isRenamed: true }
              : x
          ),
        },
      };
    });
  },

  clearTicketInstance: (projectPath, sessionId) => {
    const key = normalizePath(projectPath);
    set((state) => {
      const existing = state.projectSessions[key];
      if (!existing) return state;
      return {
        projectSessions: {
          ...state.projectSessions,
          [key]: existing.map((s) =>
            s.id === sessionId ? { ...s, ticketInstance: undefined } : s
          ),
        },
      };
    });
  },

  setProjectSessionArchived: (projectPath, sessionId, archived) => {
    const key = normalizePath(projectPath);
    set((state) => {
      const existing = state.projectSessions[key];
      if (!existing) return state;
      return {
        projectSessions: {
          ...state.projectSessions,
          [key]: existing.map((s) => (s.id === sessionId ? { ...s, archived } : s)),
        },
      };
    });
  },

  removeProjectSession: (projectPath, sessionId) => {
    const key = normalizePath(projectPath);
    set((state) => {
      const existing = state.projectSessions[key];
      if (!existing) return state;
      return {
        projectSessions: {
          ...state.projectSessions,
          [key]: existing.filter((s) => s.id !== sessionId),
        },
      };
    });
  },

  updateProjectSessionAutoName: (projectPath, sessionId, name) => {
    const key = normalizePath(projectPath);
    const existing = get().projectSessions[key];
    const index = existing?.findIndex(row => row.id === sessionId) ?? -1;
    const session = existing?.[index];
    // Multiple panes poll independently. Skip even the persist write when
    // this poll has no actual change to a session's displayed title.
    if (!session || session.isRenamed) return;
    const title = automaticSessionTitle(name);
    if (session.name === title) return;
    const updated = existing.slice();
    updated[index] = { ...session, name: title };
    set(state => ({ projectSessions: { ...state.projectSessions, [key]: updated } }));
  },

  /**
   * Drop Claude sessions this project no longer has a transcript for.
   *
   * For months MADE registered a session id that Claude never used (the pooled
   * spawn dropped `--session-id`), so this registry filled up with ids that
   * name nothing — 70% of stored rows on this machine when the bug was found.
   * They render at the TOP of the session picker and do nothing when clicked,
   * so they have to go, not just stop being created.
   *
   * Deliberately conservative:
   *  - only `type === "claude"` — `liveIds` comes from Claude's transcript dir,
   *    so codex/agy rows are not evidence-of-absence, they are out of scope;
   *  - only entries older than `minAgeMs`, because a session that was just
   *    created has no transcript yet and is not dead, merely young;
   *  - callers must pass a POSITIVE read (a non-empty `liveIds`). An empty list
   *    means "could not look", and pruning on that would wipe the registry.
   */
  pruneProjectSessions: (projectPath, liveIds, minAgeMs, scope) => {
    if (!liveIds.length) return;
    set((state) => {
      const target = canonicalPath(projectPath);
      const key = Object.keys(state.projectSessions).find((k) => canonicalPath(k) === target);
      if (!key) return state;
      const existing = state.projectSessions[key];
      if (!existing?.length) return state;
      const live = new Set(liveIds);
      const cutoff = Date.now() - minAgeMs;
      const kept = existing.filter(
        (s) => s.type !== "claude" || !ownsSession(s, scope) || live.has(s.id) || s.createdAt > cutoff
      );
      if (kept.length === existing.length) return state;
      return { projectSessions: { ...state.projectSessions, [key]: kept } };
    });
  },

  getProjectSessionsByType: (projectPath, type) => {
    const key = normalizePath(projectPath);
    const all = get().projectSessions[key] ?? [];
    return all.filter((s) => s.type === type);
  },
});
