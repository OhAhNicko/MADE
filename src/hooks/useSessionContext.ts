import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "../store";
import type { TerminalType, TerminalBackend } from "../types";
import type { AccountUsage } from "../lib/composer-usage";
import { readSessionContext, type ContextInfo } from "../lib/context-parser";
import { readSessionsIndex, resolveSessionName } from "../lib/sessions-index";
import { truncateSessionTitle } from "../lib/session-title";
import { findStatuslineContext } from "../lib/cli-statusline";
import { toWslPath } from "../lib/terminal-config";
import * as knowledgeApi from "../lib/knowledge/api";

interface UseSessionContextArgs {
  terminalId: string;
  terminalType: TerminalType;
  workingDir: string;
  /** Live session id this pane owns, or undefined while unlocked. */
  sessionResumeId?: string;
  /** Refs so the effect can stay mounted across prop changes (xterm parity). */
  serverIdRef: React.MutableRefObject<string | undefined>;
  backendRef: React.MutableRefObject<TerminalBackend | undefined>;
  workingDirRef: React.MutableRefObject<string>;
  /**
   * Read the pane's currently RENDERED rows, bottom row last.
   *
   * Optional, and only the native renderer supplies it today. When present, a
   * context percentage found in the CLI's own statusline overrides the one
   * derived from the transcript — see the note in the poll.
   */
  readScreenLines?: () => Promise<string[]>;
}

export interface UseSessionContextResult {
  accountUsage: AccountUsage | null;
  contextInfo: ContextInfo | null;
  setContextInfo: React.Dispatch<React.SetStateAction<ContextInfo | null>>;
  /** Manual re-read (header click). No drift/registry side effects. */
  refreshContext: () => Promise<void>;
}

/**
 * The pane's cwd in the namespace the BACKEND reads paths in.
 *
 * `wsl` needs the Unix path — the CLIs run inside the guest and record
 * `/mnt/c/...`, so handing them the Windows spelling matches nothing. `ssh`
 * already holds a remote Unix path. Everything else passes through.
 *
 * Empty string when the WSL conversion fails, which the backends treat as "no
 * project scope" — the same as before this was threaded through.
 */
function contextProjectPath(backend: TerminalBackend, workingDir: string): string {
  if (backend === "wsl") return toWslPath(workingDir) || "";
  return workingDir;
}

/** CLI types that write a readable session transcript. */
function contextSupported(type: TerminalType): boolean {
  return type === "claude" || type === "codex" || type === "agy";
}

export function useSessionContext({
  terminalId,
  terminalType,
  workingDir,
  sessionResumeId,
  serverIdRef,
  backendRef,
  workingDirRef,
  readScreenLines,
}: UseSessionContextArgs): UseSessionContextResult {
  const [contextInfo, setContextInfo] = useState<ContextInfo | null>(null);
  const [usage, setUsage] = useState<AccountUsage | null>(null);
  const readScreenLinesRef = useRef(readScreenLines);
  readScreenLinesRef.current = readScreenLines;

  // Publish only the pane binding. A null id explicitly clears a previous one.
  const identityRef = useRef({ terminalId, terminalType, workingDir });
  identityRef.current = { terminalId, terminalType, workingDir };

  useEffect(() => {
    if (!contextSupported(terminalType) || !workingDir) return;
    void knowledgeApi
      .paneUpdate({
        paneId: terminalId,
        projectPath: workingDir,
        agentKind: terminalType,
        sessionId: sessionResumeId || null,
        status: "active",
      })
      .catch(() => {});
  }, [terminalId, terminalType, workingDir, sessionResumeId]);

  // Closed is reported on unmount ONLY. Putting it in the effect above would
  // make every session-id change emit a spurious close for a pane that is still
  // very much alive, since React runs the cleanup on each dep change.
  useEffect(() => {
    return () => {
      const { terminalId: id, terminalType: type, workingDir: dir } = identityRef.current;
      if (!contextSupported(type) || !dir) return;
      void knowledgeApi
        .paneUpdate({
          paneId: id,
          projectPath: dir,
          agentKind: type,
          sessionId: null,
          status: "closed",
        })
        .catch(() => {});
    };
  }, []);

  /**
   * Overlay the CLI's OWN context reading on top of the transcript-derived one.
   *
   * The transcript route has to find the right session, find its last
   * token-usage event and divide; each step can fail quietly, and when it does
   * the `__latest__` fallback reports zero tokens used — a confident, wrong
   * "100% left" while Codex's own statusline said 32%. The statusline cannot
   * disagree with the CLI because it IS the CLI's answer.
   *
   * Only the percentage is taken. Model, cost, rate limits and session name
   * have no statusline equivalent and still come from the transcript.
   */
  const applyStatusline = useCallback(async (info: ContextInfo): Promise<ContextInfo> => {
    const read = readScreenLinesRef.current;
    if (!read) return info;
    try {
      const hit = findStatuslineContext(await read());
      if (!hit) return info;
      const percent = Math.max(0, Math.min(100, hit.percentLeft));
      return { ...info, percent, remaining: Math.round((percent / 100) * info.window) };
    } catch {
      return info; // pane torn down mid-read, or no buffer yet
    }
  }, []);

  // Keep the account snapshot across a first binding or an explicit New.
  // Never reuse it across CLI or launch target changes.
  const accountTarget = JSON.stringify([terminalType, backendRef.current, serverIdRef.current]);
  useEffect(() => { setUsage(null); }, [accountTarget]);
  const refreshGeneration = useRef(0);
  useEffect(() => {
    setContextInfo(null);
    setUsage(prev => prev?.percentLeft != null ? { ...prev, percentLeft: undefined } : prev);
    if (!contextSupported(terminalType)) return;
    let cancelled = false;
    let pollCount = 0;

    const poll = async () => {
      const isSsh = !!serverIdRef.current;
      const backend = isSsh
        ? "ssh"
        : (backendRef.current ?? useAppStore.getState().terminalBackend ?? "wsl");
      // Antigravity publishes a workspace conversation index but no equivalent
      // of the other CLIs' context percentage. Never invent quota data or
      // silently swap a bound conversation for a more recently touched one.
      if (terminalType === "agy") {
        if (!sessionResumeId || pollCount++ % 6 !== 0) return;
        const rows = await readSessionsIndex(contextProjectPath(backend, workingDir), backend, serverIdRef.current, "agy");
        if (cancelled) return;
        const row = rows.find(r => r.sessionId === sessionResumeId);
        if (!row) return;
        const id = sessionResumeId;
        const store = useAppStore.getState();
        const name = resolveSessionName(row);
        if (!store.projectSessions[workingDir.replace(/\\/g, "/")]?.some(s => s.id === id)) {
          store.registerProjectSession(workingDir, {
            id, name, type: "agy", createdAt: row.updatedMs || Date.now(), isRenamed: false,
          });
        } else if (row.customTitle || row.summary) {
          store.updateProjectSessionAutoName(workingDir, id, name);
        }
        return;
      }
      let title = "";
      const raw = await readSessionContext(terminalType, sessionResumeId, backend,
        serverIdRef.current, contextProjectPath(backend, workingDirRef.current),
        (snapshot, name) => {
          title = name || "";
          if (!cancelled) setUsage(snapshot);
        });
      if (cancelled || !sessionResumeId || (!raw && !title)) return;
      if (raw) {
        const info = await applyStatusline(raw);
        if (cancelled) return;
        setContextInfo(info);
      }
      const store = useAppStore.getState();
      const key = workingDir.replace(/\\/g, "/");
      const existing = (store.projectSessions[key] ?? []).find((s) => s.id === sessionResumeId);
      // Capped here, at the ONE point a CLI title becomes a MADE session
      // name. Codex hands back the raw first message until it summarises,
      // so an uncapped name reached the header, the picker and the
      // persisted registry at full length. See lib/session-title.ts.
      const autoName = truncateSessionTitle(title);

      // Ensure session exists in registry (disk detection doesn't register)
      if (!existing) {
        store.registerProjectSession(workingDir, {
          id: sessionResumeId,
          name: autoName || "",
          type: terminalType,
          createdAt: Date.now(),
          isRenamed: false,
        });
      } else if (autoName) {
        if (terminalType === "claude") {
          // Claude /rename is intentional — always override, even MADE user renames
          if (existing.name !== autoName) {
            store.renameProjectSession(workingDir, sessionResumeId, autoName);
          }
        } else {
          // Codex auto-titles — only update if user hasn't renamed in MADE
          store.updateProjectSessionAutoName(workingDir, sessionResumeId, autoName);
        }
      }
    };

    // Remote panes poll far less often. A local read is a file read; an SSH
    // read is an entire new ssh connection, because Windows OpenSSH has no
    // ControlMaster and `ssh_exec_internal` therefore cannot multiplex — so
    // every poll pays a full TCP + crypto handshake. At 5s, four remote panes
    // would open ~48 connections a minute across Tailscale for a header that
    // changes slowly.
    const intervalMs = serverIdRef.current ? 15_000 : 5_000;
    const startTimer = setTimeout(() => {
      poll();
      intervalId = setInterval(poll, intervalMs);
    }, 0);
    let intervalId: ReturnType<typeof setInterval> | undefined;

    return () => {
      cancelled = true;
      refreshGeneration.current++;
      clearTimeout(startTimer);
      if (intervalId) clearInterval(intervalId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalType, sessionResumeId, terminalId, workingDir, accountTarget]);

  const refreshContext = useCallback(async () => {
    if (!sessionResumeId || !contextSupported(terminalType)) return;
    const generation = ++refreshGeneration.current;
    const isSsh = !!serverIdRef.current;
    const backend = isSsh
      ? "ssh"
      : (backendRef.current ?? useAppStore.getState().terminalBackend ?? "wsl");
    const raw = await readSessionContext(terminalType, sessionResumeId || undefined, backend, serverIdRef.current, contextProjectPath(backend, workingDirRef.current));
    const info = raw === null ? null : await applyStatusline(raw);
    if (info && refreshGeneration.current === generation) {
      setContextInfo(info);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalType, sessionResumeId, terminalId, workingDir]);

  const accountUsage = usage ?? contextInfo;
  return { contextInfo, setContextInfo, refreshContext, accountUsage };
}
