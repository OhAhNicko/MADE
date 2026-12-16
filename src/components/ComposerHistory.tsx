import { refreshPaneSession } from "../lib/session-probe";
import { readSessionsIndex } from "../lib/sessions-index";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useAppStore } from "../store";
import { backendLabel, serverById } from "../lib/cli-availability";
import { isTerminalActive } from "../lib/terminal-activity";
import { sessionStillExists } from "../lib/session-exists";
import { ownsSession, sessionBinding } from "../lib/session-ownership";
import { sessionInUse } from "../lib/session-dedup";
import { historyAction, historyMembership, historyTitle, type HistoryPayload, type HistoryRow, type HistoryScope, type HistorySource } from "../lib/session-history";
import { focusExisting, historyBinding, historyCatalog, historyLocation, launchHistoryPane, openHistoryRows, readHistory } from "../lib/session-history-index";
import { useOverlayPopupAnchor } from "../native-term/useOverlayPopupAnchor";

interface Props {
  source: HistorySource;
  currentSessionId?: string;
  anchorRef: RefObject<HTMLElement | null>;
  onSwitch: (id?: string) => void;
  onClose: () => void;
}

/** All actions resolve to a row from this open picker. The overlay never
 * supplies a path, launch flags or a session id to the PTY directly. */
export default function ComposerHistory({ source, currentSessionId, anchorRef, onSwitch, onClose }: Props) {
  const id = useId();
  const [scope, setScope] = useState<HistoryScope>("workspace");
  const [external, setExternal] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ view: string; rows: HistoryRow[] }>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState<string>();
  const [warnRunning, setWarnRunning] = useState(false);
  const checking = useRef(false);
  const generation = useRef(0);
  const tabs = useAppStore(s => s.tabs);
  const restore = useAppStore(s => s.restoreLastSession);
  const registry = useAppStore(s => s.projectSessions);
  const open = useMemo(() => openHistoryRows(), [tabs]);
  const { terminalId, cli, backend, serverId, cwd } = source;
  const target = historyBinding(source, cli, cwd);
  const catalog = useMemo(() => historyCatalog({ terminalId, cli, backend, serverId, cwd }, scope, registry),
    [terminalId, cli, backend, serverId, cwd, target, scope, registry, refresh]);
  const membership = useMemo(() => historyMembership(catalog.verified, catalog.paths, external), [catalog, external]);
  const view = JSON.stringify([terminalId, target, scope, external]);
  const session = useRef(currentSessionId);
  useLayoutEffect(() => {
    session.current = currentSessionId;
    setConfirm(undefined);
  }, [currentSessionId, view]);
  useEffect(() => { refreshPaneSession(terminalId); }, [terminalId, refresh]);
  useEffect(() => {
    const current = ++generation.current;
    const active = () => current === generation.current;
    const refreshing = result?.view === view && !!result.rows.length;
    let latest: HistoryRow[] | undefined;
    if (!refreshing) setLoading(true);
    setNotice("");
    void readHistory({ terminalId, cli, backend, serverId, cwd }, catalog, external, active, rows => {
      latest = rows;
      // Stream the first load. For same-view refreshes replace the old
      // complete snapshot only once, after the new previews are ready.
      if (!refreshing && active()) setResult({ view, rows });
    }).then(() => {
      if (refreshing && active() && latest) setResult({ view, rows: latest });
    }).catch(() => { if (active()) setNotice("Couldn’t read this history. Try refreshing."); })
      .finally(() => { if (active()) setLoading(false); });
    return () => { generation.current++; };
    // Registry titles are read below. Only membership changes require I/O.
  }, [terminalId, cli, backend, serverId, cwd, view, membership, refresh]);
  const listed = useMemo(() => {
    if (!result || result.view !== view) return [];
    return result.rows.flatMap(row => {
      const registered = catalog.verified.get(row.key);
      // Membership can change before the refreshed metadata arrives.
      if (row.external !== external || catalog.verified.has(row.key) === external) return [];
      const hit = open.get(row.key);
      return [{ ...row, title: historyTitle(row, registered, catalog.names.get(row.key)),
        open: !!hit, current: hit?.terminalId === terminalId }];
    });
  }, [result, view, catalog, external, open, terminalId]);

  useLayoutEffect(() => {
    if (confirm && confirm !== "new" && !listed.some(row => row.key === confirm)) setConfirm(undefined);
  }, [confirm, listed]);

  async function pick(row: HistoryRow, confirmed: boolean) {
    if (checking.current || external !== row.external || (confirmed && confirm !== row.key)) return;
    if (focusExisting(row.key)) { onClose(); return; }
    const action = historyAction(source, row);
    if (action === "focus") { setNotice("This pane closed. Refresh to try again."); return; }
    const running = () => action === "replace" && isTerminalActive(terminalId);
    if (!confirmed && (external || running())) {
      setWarnRunning(running());
      setConfirm(row.key);
      return;
    }
    const current = generation.current;
    const binding = historyBinding(source, row.cli, row.cwd);
    if (sessionBinding(binding, row.id) !== row.key) return;
    checking.current = true;
    setBusy(true);
    setConfirm(undefined);
    setNotice("");
    try {
      // In particular, AGY can retain a conversation file after its
      // workspace index reports a different parent or project.
      const listed = (!external && row.cli !== "agy") ||
        (await readSessionsIndex(historyLocation(source, row.cwd), backend, serverId, row.cli))
          .some(entry => entry.sessionId === row.id && !entry.isSidechain);
      const exists = listed && await sessionStillExists(row.cli, row.id, row.cwd, backend, serverId, "switch");
      if (current !== generation.current || session.current !== currentSessionId ||
          historyBinding(source, row.cli, row.cwd) !== binding) return;
      if (!exists) {
        setNotice("This session is unavailable. Your current pane is unchanged.");
        return;
      }
      if (!external && !useAppStore.getState().projectSessions[row.registryPath ?? row.cwd.replace(/\\/g, "/")]
        ?.some(entry => entry.id === row.id && ownsSession(entry, binding))) {
        setNotice("This entry changed. Refresh to try again.");
        return;
      }
      if (focusExisting(row.key)) { onClose(); return; }
      if (sessionInUse(row.id, terminalId)) {
        setNotice("This session is already running under another target.");
        return;
      }
      if (running() && !(confirmed && warnRunning)) {
        setWarnRunning(true);
        setConfirm(row.key);
        return;
      }
      if (action === "replace") onSwitch(row.id);
      else launchHistoryPane(source, row);
      onClose();
    } finally {
      checking.current = false;
      setBusy(false);
    }
  }

  // The clock and /resume share a trigger. Follow the whole dock when
  // the user resizes a split or the message field grows.
  const dock = anchorRef.current?.closest<HTMLElement>(".mc-dock");
  const payload: HistoryPayload = {
    history: true, fromComposer: !!dock, rows: listed, scope, external, loading, busy, notice, restore,
    target: backendLabel(backend, serverById(serverId)), confirmKey: confirm,
    confirmRunning: !!confirm && (confirm === "new" || warnRunning),
  };
  useOverlayPopupAnchor({
    id: "agent-history-" + terminalId + "-" + id,
    kind: "session-picker", open: true, anchorRef, positionElement: dock, payload,
    onAction(action, data) {
      if (action === "__dismiss__") { onClose(); return; }
      if (checking.current) return;
      const store = useAppStore.getState();
      if (action === "refresh") setRefresh(n => n + 1);
      if (action === "restore" && typeof data === "boolean") store.setRestoreLastSession(data);
      if (action === "external" && typeof data === "boolean") setExternal(data);
      if (action === "scope" && (data === "workspace" || data === "project" || data === "all")) setScope(data);
      if (action === "cancel") setConfirm(undefined);
      if (action === "new") {
        if (isTerminalActive(terminalId)) { setConfirm("new"); return; }
        onSwitch(); onClose(); return;
      }
      if (action === "confirm" && confirm === "new" && data === "new") { onSwitch(); onClose(); return; }
      const fields = data as { key?: string; title?: string } | undefined;
      const row = listed.find(entry => entry.key === fields?.key);
      if (!row || row.external !== external) return;
      if (action === "pick" || action === "confirm") void pick(row, action === "confirm");
      if (external) return;
      if (action === "rename" && typeof fields?.title === "string" && fields.title.trim()) {
        store.renameProjectSession(row.registryPath ?? row.cwd, row.id, fields.title.trim().slice(0, 150));
      }
      if (action === "remove" && !openHistoryRows().has(row.key)) {
        store.removeProjectSession(row.registryPath ?? row.cwd, row.id);
      }
    },
  });
  return null;
}
