import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LuArrowDown, LuArrowUp, LuCheck, LuChevronDown, LuChevronRight, LuFilter,
  LuFolder, LuPencil, LuPlus, LuRefreshCw, LuSearch, LuServer, LuTrash2, LuX } from "react-icons/lu";
import { SiClaude, SiOpenai } from "react-icons/si";
import { AntigravityIcon } from "../components/AntigravityIcon";
import { type OverlayPopupMsg, emitOverlayAction, emitOverlayFocus } from "../lib/overlay-bridge";
import { type HistoryPayload, type HistoryRow, filterHistory, historyPanelBounds } from "../lib/session-history";
import { relativeShort } from "../lib/relative-time";
import "./session-history.css";

const agents = { claude: "Claude", codex: "Codex", agy: "Antigravity" };
const icons = { claude: SiClaude, codex: SiOpenai, agy: AntigravityIcon };
const scopes = ["workspace", "project", "all"] as const;
const titles = ["Workspace", "Project", "All"];
const name = (row: HistoryRow) => row.title || row.preview?.slice(0, 100) || "Untitled conversation";

export function SessionHistoryPanel({ msg, registerEl, closeLocal }: {
  msg: OverlayPopupMsg;
  registerEl: (id: string, el: HTMLElement | null) => void;
  closeLocal: (id: string) => void;
}) {
  const p = msg.payload as HistoryPayload;
  const anchor = msg.rect!;
  const ref = useCallback((el: HTMLElement | null) => registerEl(msg.id, el), [registerEl, msg.id]);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // A metadata batch can add preview lines or move newer sessions above the
  // reader. Keep the same keyed row just below the sticky project heading.
  const pinned = useRef<{ row: Element; offset: number } | null>(null);
  const rememberPosition = useCallback(() => {
    const el = list.current;
    pinned.current = null;
    if (!el || el.scrollTop <= 0) return;
    const rect = el.getBoundingClientRect();
    const header = el.querySelector<HTMLElement>(".sh-group")?.offsetHeight ?? 0;
    const row = document.elementFromPoint(rect.left + rect.width / 2, rect.top + header + 2)?.closest(".sh-row");
    if (row && el.contains(row)) pinned.current = { row, offset: row.getBoundingClientRect().top - rect.top };
  }, []);
  useLayoutEffect(() => {
    const el = list.current;
    const pin = pinned.current;
    if (el && pin && el.contains(pin.row)) {
      const delta = pin.row.getBoundingClientRect().top - el.getBoundingClientRect().top - pin.offset;
      if (Math.abs(delta) >= 1) el.scrollTop += delta;
    }
    rememberPosition();
  }, [p.rows, rememberPosition]);
  const [query, setQuery] = useState("");
  const [cli, setCli] = useState("");
  const [byName, setByName] = useState(false);
  const [filters, setFilters] = useState(false);
  const [current, setCurrent] = useState<string>();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string>();
  const [edit, setEdit] = useState<string>();
  const [remove, setRemove] = useState<string>();
  const act = (action: string, data?: unknown) => emitOverlayAction({ id: msg.id, action, data });
  const close = () => { closeLocal(msg.id); act("__dismiss__"); };
  const cancel = () => { act("cancel"); input.current?.focus(); };
  const choose = (row: HistoryRow) => { if (!p.busy && !p.confirmKey) act("pick", { key: row.key }); };
  const groups = useMemo(() => {
    const map = new Map<string, HistoryRow[]>();
    for (const row of filterHistory(p.rows, query, cli, byName)) {
      const bucket = map.get(row.cwd) ?? [];
      bucket.push(row);
      map.set(row.cwd, bucket);
    }
    return Array.from(map.entries());
  }, [p.rows, query, byName, cli]);
  const ordered = groups.flatMap(([cwd, rows]) => collapsed.has(cwd) ? [] : rows);
  const active = ordered.findIndex(row => row.key === current);
  const index = active < 0 && ordered.length ? 0 : active;
  const chosen = ordered[index];
  const pending = p.rows.find(row => row.key === p.confirmKey);
  const count = groups.reduce((s, [, rows]) => s + rows.length, 0);
  const reset = () => {
    setCurrent(undefined); setExpanded(undefined); setEdit(undefined); setRemove(undefined);
    setCollapsed(new Set());
    pinned.current = null;
    if (list.current) list.current.scrollTop = 0;
  };
  useEffect(() => {
    let disposed = false;
    const focus = () => {
      if (disposed) return;
      emitOverlayFocus(true);
      input.current?.focus();
    };
    void invoke("overlay_set_focusable", { focusable: true }).then(focus, focus);
    return () => {
      disposed = true;
      emitOverlayFocus(false);
      void invoke("overlay_set_focusable", { focusable: false }).catch(() => {});
    };
  }, []);
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault(); e.stopPropagation();
        if (p.confirmKey) cancel();
        else if (edit || remove) { setEdit(undefined); setRemove(undefined); }
        else if (filters) setFilters(false);
        else if (expanded) setExpanded(undefined);
        else close();
        return;
      }
      if (edit || remove || p.busy || p.confirmKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const i = Math.max(0, Math.min(ordered.length - 1, index + (e.key === "ArrowDown" ? 1 : -1)));
        setCurrent(ordered[i]?.key);
        list.current?.querySelectorAll(".sh-main")[i]?.scrollIntoView({ block: "nearest" });
        input.current?.focus({ preventScroll: true });
      } else if (e.key === "Enter" && e.target === input.current && chosen) {
        e.preventDefault(); choose(chosen);
      }
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  });

  const bounds = historyPanelBounds(anchor, p.fromComposer, window.innerWidth, window.innerHeight);
  const disabled = p.busy || !!p.confirmKey;
  return <div onPointerDown={close} className="sh-mask">
    <section ref={ref} role="dialog" aria-label="Agent Session History" className="sh-panel"
      style={bounds} onPointerDown={e => e.stopPropagation()} onContextMenu={e => e.preventDefault()}>
      <header className="sh-top">
        <div><strong>Agent Session History</strong><small>{p.external ? "External history" : "Indexed history"}</small></div>
        <span className="sh-host"><LuServer/>{p.target}</span>
        <button disabled={disabled} aria-label="Filter sessions" aria-expanded={filters}
          onClick={() => setFilters(!filters)}><LuFilter/>{cli && <i/>}</button>
        <button disabled={disabled} aria-label="Refresh history" onClick={() => act("refresh")}><LuRefreshCw/></button>
        <button aria-label="Close session history" onClick={close}><LuX/></button>
      </header>
      <div className="sh-scope" role="group" aria-label="History scope">
        {scopes.map((value, i) => <button key={value} aria-pressed={p.scope === value} disabled={disabled}
          onClick={() => { reset(); act("scope", value); }}>{titles[i]}</button>)}
      </div>
      <label className="sh-search"><LuSearch/>
        <input ref={input} placeholder="Search sessions" type="search" aria-label="Search sessions" disabled={disabled}
          value={query} onChange={e => { setQuery(e.target.value); reset(); }}/>
      </label>
      {filters && <div className="sh-filters">
        {["", "claude", "codex", "agy"].map(agent => <button key={agent} disabled={disabled}
          aria-pressed={cli === agent} onClick={() => { setCli(agent); reset(); }}>
          {agent ? agents[agent as keyof typeof agents] : "All agents"}
        </button>)}
        <label><input type="checkbox" checked={p.restore} onChange={e => act("restore", e.target.checked)}/>Restore on startup</label>
      </div>}
      <div className="sh-meta">
        <strong>{count} of {p.rows.length} sessions{p.loading && p.rows.length > 0 ? "…" : ""}</strong>
        <button disabled={disabled} aria-pressed={p.external} onClick={() => { reset(); act("external", !p.external); }}>
          {p.external ? "MADE history" : "External history"}
        </button>
        <button disabled={disabled} aria-label="Sort history" onClick={() => { reset(); setByName(!byName); }}>
          {byName ? "Title" : "Last updated"}<LuChevronDown size={12}/>
        </button>
      </div>
      {p.notice && <div role="status" className="sh-note">{p.notice}</div>}
      {p.confirmKey && <div className="sh-confirm" role="alertdialog">
        <strong>{pending ? name(pending) : "New session"}</strong>
        <p>{pending?.external && "This session may still be active in Orca or another app. "}
          {p.confirmRunning ? "Running work in this pane will stop. Continue?" : "Open it in MADE?"}</p>
        <div><button autoFocus disabled={p.busy} onClick={cancel}>Cancel</button>
          <button disabled={p.busy} onClick={() => act("confirm", pending ? { key: pending.key } : "new")}>
            {pending ? "Resume session" : "Start fresh"}
          </button></div>
      </div>}
      <div ref={list} className="sh-list" onScroll={rememberPosition} aria-busy={p.loading}>
        {groups.map(([cwd, group]) => <div key={cwd}>
          <button className="sh-group" aria-expanded={!collapsed.has(cwd)} disabled={disabled} onClick={() => {
            const next = new Set(collapsed);
            if (next.has(cwd)) next.delete(cwd); else next.add(cwd);
            setCollapsed(next);
          }}>
            <LuFolder/><span>{group[0].group}</span><small>{group.length}</small>
            {collapsed.has(cwd) ? <LuChevronRight/> : <LuChevronDown/>}
          </button>
          {!collapsed.has(cwd) && group.map(row => {
            const Icon = icons[row.cli];
            const more = expanded === row.key;
            const preview = row.preview?.replace(/\*\*/g, "");
            return <article key={row.key} className="sh-row" data-selected={chosen?.key === row.key || more}>
              <button type="button" className="sh-main" disabled={disabled} aria-current={chosen?.key === row.key}
                onPointerMove={() => setCurrent(row.key)} onFocus={() => setCurrent(row.key)} onClick={() => choose(row)}>
                <strong>{name(row)}</strong>
                {preview && <span className="sh-preview"><b>{row.previewRole === "user" ? "You" : "Agent"}: </b>{preview}</span>}
                <span className="sh-details">
                  <Icon size={14}/><span>{agents[row.cli]}</span>
                  {row.messageCount != null && <span>{row.messageCount} msgs</span>}
                  {!!row.modifiedMs && <span>{relativeShort(row.modifiedMs)}</span>}
                  {row.model && <span>{row.model}</span>}
                  {row.open && <b>{row.current ? "Current" : "Open"}</b>}
                </span>
              </button>
              <button className="sh-more" disabled={disabled} aria-label={"Details for " + name(row)}
                aria-expanded={more} onClick={() => { setExpanded(more ? undefined : row.key); setEdit(undefined); setRemove(undefined); }}>
                <LuChevronDown/>
              </button>
              {more && <div className="sh-expand">
                <span>{row.cwd}</span>
                {row.transcriptStatus === "missing" && <span>Transcript unavailable</span>}
                {!row.external && (edit === row.key ? (
                  <form onSubmit={e => {
                    e.preventDefault();
                    const title = new FormData(e.currentTarget).get("title");
                    if (title) act("rename", { key: row.key, title });
                    setEdit(undefined);
                  }}><input name="title" aria-label="Session name" defaultValue={name(row)} autoFocus maxLength={150}/>
                    <button><LuCheck/>Save</button></form>
                ) : remove === row.key ? <div>
                  <button onClick={() => setRemove(undefined)}>Cancel</button>
                  <button onClick={() => { act("remove", { key: row.key }); setRemove(undefined); }}>Remove from list</button>
                </div> : <div>
                  <button disabled={disabled} onClick={() => setEdit(row.key)}><LuPencil/>Rename</button>
                  {!row.open && <button disabled={disabled} onClick={() => setRemove(row.key)}><LuTrash2/>Remove</button>}
                </div>)}
              </div>}
            </article>;
          })}
        </div>)}
        {!groups.length && <div className="sh-empty">{p.loading ? "Reading sessions…" :
          query || cli ? "No matching sessions" : p.external ? "No external sessions found" :
            <>
              <strong>No verified MADE sessions here</strong>
              <p>Older MADE conversations and sessions from other apps are in External history.</p>
              <button disabled={disabled} onClick={() => { reset(); act("external", true); }}>
                Browse external history
              </button>
            </>}</div>}
      </div>
      <footer>
        <span><kbd><LuArrowUp/></kbd><kbd><LuArrowDown/></kbd> Select</span>
        <span><kbd>Enter</kbd> Open</span>
        <button disabled={disabled} onClick={() => act("new")}><LuPlus/>New session</button>
      </footer>
    </section>
  </div>;
}
