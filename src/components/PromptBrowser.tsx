import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type RefObject } from "react";
import { LuArrowUpRight, LuBookmark, LuCheck, LuChevronDown, LuCircle, LuCircleAlert, LuCircleCheck,
  LuCopy, LuFileDown, LuFileUp, LuGripVertical, LuListOrdered, LuLoaderCircle, LuPin, LuPinOff, LuPlus,
  LuSearch, LuSettings, LuTrash2, LuX } from "react-icons/lu";
import { promptSurface, type PromptAction } from "../lib/menu/prompt-actions";
import { projectKey, type LibraryItem, type Project, type SentPrompt, type SentQuery } from "../lib/prompt-library";
import { useSentPrompts } from "../hooks/useSentPrompts";
import { runningPane } from "../lib/queue-checkpoints";
import { selectPrompts } from "../lib/prompt-workspace";
import PromptImages from "./PromptImages";

export type Entry = LibraryItem | SentPrompt;
export const entryTitle = (entry: Entry) => "kind" in entry ? entry.title : entry.text.trim().split("\n", 1)[0].slice(0, 140);
export const entryText = (entry: Entry) => "kind" in entry ? entry.prompts : [entry.text];
export const agentLabel = (cli: string) => ({ agy: "Antigravity", codex: "Codex", claude: "Claude" }[cli] ?? cli);
const time = (at?: number) => at ? new Date(at).toLocaleString(undefined, {dateStyle:"short", timeStyle:"short"}) : "";

interface Props {
  tab: "saved" | "sent";
  entries: LibraryItem[];
  sentPage: RefObject<SentPrompt[]>;
  historyVersion: number;
  historyCount: number;
  historyLimit: number;
  onSettings: () => void;
  scope: string;
  project: Project;
  projectName: (project: Project | null) => string;
  terminalId: string;
  sessionId?: string;
  agent: string;
  busy: boolean;
  active: boolean;
  ready: boolean;
  hasDraft: boolean;
  occupied: boolean;
  picking: boolean;
  cancelPicking: () => void;
  focusSearch: number;
  act: (action: PromptAction, id?: string) => void;
  onUse: (entry: Entry, send: boolean) => void;
  onList: (entries: Entry[]) => void;
  reorder: (from: string, to: string) => void;
  onImport: () => void;
  onExport: (items: LibraryItem[]) => void;
  onClear: (filter: SentQuery) => void;
}

function status(item: LibraryItem) {
  return item.status === "working" && item.runId && !runningPane(item.runId) ? "sent" : item.status;
}

function statusLabel(item: LibraryItem) {
  const state = status(item);
  if (!state) return "Unsent";
  const label = { working: "Working", sent: "Sent", done: "Completed", blocked: "Needs review" }[state];
  return [label, time(item.lastUsed)].filter(Boolean).join(" · ");
}

function StatusIcon({ item }: {item: LibraryItem}) {
  switch (status(item)) {
    case "sent": return <LuCheck aria-label="Sent"/>;
    case "working": return <LuLoaderCircle className="mq-spin" aria-label="Working"/>;
    case "done": return <LuCircleCheck className="mp-done" aria-label="Completed"/>;
    case "blocked": return <LuCircleAlert className="mp-blocked" aria-label="Needs review"/>;
    default: return <LuCircle aria-label="Unsent"/>;
  }
}

export default function PromptBrowser({ tab, entries, project, projectName, terminalId, sessionId, agent, scope, busy,
  sentPage, historyVersion, historyCount, historyLimit, onSettings,
  active, ready, hasDraft, occupied, picking, cancelPicking, focusSearch, act, onUse, onList, reorder, onImport, onExport, onClear }: Props) {
  const saved = tab === "saved";
  const [query, setQuery] = useState("");
  const [folder, setFolder] = useState("");
  const [hideSent, setHideSent] = useState(false);
  const [session, setSession] = useState(false);
  const [cli, setCli] = useState("");
  const [day, setDay] = useState("");
  const [expanded, setExpanded] = useState("");
  const [selected, setSelected] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState("");
  const [limit, setLimit] = useState(60);
  const search = useRef<HTMLInputElement>(null);
  const anchor = useRef("");
  const list = useRef<HTMLDivElement>(null);
  const drag = useRef<string>("");
  const [drop, setDrop] = useState("");
  const home = projectKey(project);
  const searchText = query.trim().toLowerCase();
  const filter = useMemo<SentQuery | undefined>(() => saved ? undefined : {
    scope: session ? home : scope, query: searchText, agent: session ? agent : cli, day,
    session: session ? { terminalId, sessionId } : undefined,
  }, [saved, scope, session, home, searchText, cli, agent, day, terminalId, sessionId]);
  const history = useSentPrompts(filter, historyVersion);
  useLayoutEffect(() => {
    sentPage.current = history.rows;
    return () => { sentPage.current = []; };
  }, [sentPage, history.rows]);
  useEffect(() => {
    if (!saved) setSelected([]);
  }, [historyVersion, saved]);

  const scoped = !saved ? [] : scope === "*" ? entries : entries.filter(row => projectKey(row.project) === scope);
  const data = new Map<string, Entry>((saved ? scoped : history.rows).map(row => [row.id, row]));
  const folders = [...new Set(scoped.flatMap(row => row.folder ? [row.folder] : []))].sort();
  const selectedFolder = folders.includes(folder) ? folder : "";
  // Keep only explicitly selected Sent rows alive when changing pages.
  const chosen = saved ? selected.flatMap(row => data.get(row.id) ?? []) : selected;
  const matches: Entry[] = saved ? scoped.filter(row => {
    if (selectedFolder && selectedFolder !== row.folder) return false;
    if (hideSent && status(row) && status(row) !== "blocked") return false;
    return !searchText || [row.title, ...row.prompts, row.folder]
      .some(value => value.toLowerCase().includes(searchText));
  }) : history.rows;
  const hasPages = !saved && (history.offset > 0 || history.hasNext);
  const filtered = !!(searchText || cli || day || session);
  const ids = matches.map(row => row.id);
  const current = ids.includes(cursor) ? cursor : ids[0];
  const count = chosen.reduce((n, entry) => n + entryText(entry).length, 0);

  useEffect(() => { search.current?.focus(); }, [focusSearch]);
  useEffect(() => {
    setCursor("");
    setLimit(60);
    if (list.current) list.current.scrollTop = 0;
  }, [scope, query, day, cli, session, folder, hideSent, history.offset]);

  function select(id: string, range = false) {
    const selectedIds = selectPrompts(chosen.map(row => row.id), ids, id, range ? anchor.current : undefined);
    const existing = new Map(chosen.map(row => [row.id, row]));
    setSelected(selectedIds.map(key => data.get(key) ?? existing.get(key)!));
    if (!range) anchor.current = id;
  }
  function choose(event: MouseEvent, entry: Entry) {
    if (busy) return;
    if (picking || event.ctrlKey || event.metaKey || event.shiftKey || chosen.length) select(entry.id, event.shiftKey);
    else if (!active) onUse(entry, false);
  }
  function targetAt(e: PointerEvent) {
    const row = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-mp-row]");
    if (!row || !list.current?.contains(row)) return "";
    const target = row.dataset.mpRow ?? "";
    const from = data.get(drag.current), to = data.get(target);
    return from && to && "kind" in from && "kind" in to && from.pinned === to.pinned ? target : "";
  }
  function endDrag() { drag.current = ""; setDrop(""); }

  return <>
    <div className="mp-tools">
      <label className="mp-search">
        <LuSearch/>
        <input ref={search} placeholder={saved ? "Search saved prompts" : "Search sent prompts"} aria-label="Search prompts"
          value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || !matches.length || busy) return;
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              const i = Math.max(0, Math.min(matches.length-1, ids.indexOf(current) + (e.key === "ArrowDown" ? 1 : -1)));
              setCursor(ids[i]);
              setLimit(n => Math.max(n, i + 1));
              requestAnimationFrame(() => list.current?.children[i]?.scrollIntoView({block:"nearest"}));
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (picking || e.ctrlKey || e.metaKey || chosen.length) select(current, e.shiftKey);
              else if (!active) onUse(data.get(current)!, false);
            }
          }}/>
        {query && <button aria-label="Clear search" onClick={() => setQuery("")}><LuX/></button>}
      </label>
      {saved && <button className="mp-primary" onClick={() => act("new")} disabled={busy}><LuPlus/>New</button>}
    </div>
    <div className="mp-filters">
      {saved ? <>
        <select aria-label="Folder" value={selectedFolder} onChange={e => setFolder(e.target.value)}>
          <option value="">All folders</option>
          {folders.map(f => <option key={f}>{f}</option>)}
        </select>
        <label><input type="checkbox" checked={hideSent} onChange={e => setHideSent(e.target.checked)}/>Hide sent</label>
        <div className="mp-spacer"/>
        <button aria-label="Import prompt library" data-tooltip="Import prompts from JSON" disabled={busy} onClick={onImport}><LuFileUp/></button>
        <button aria-label="Export prompts" data-tooltip={chosen.length ? "Export selected prompts" : "Export filtered prompts"}
          disabled={busy || !(chosen.length || matches.length)} onClick={() => onExport((chosen.length ? chosen : matches) as LibraryItem[])}><LuFileDown/></button>
      </> : <>
        <select aria-label="Filter by agent" value={session ? agent : cli} disabled={session} onChange={e => setCli(e.target.value)}>
          <option value="">All agents</option>
          {["claude","codex","agy"].map(id => <option key={id} value={id}>{agentLabel(id)}</option>)}
        </select>
        <input type="date" aria-label="Filter by date" value={day} onChange={e => setDay(e.target.value)}/>
        <label><input type="checkbox" checked={session} disabled={scope !== "*" && scope !== home}
          onChange={e => setSession(e.target.checked)}/>This session</label>
        <div className="mp-spacer"/>
        <button aria-label="Clear matching history" data-tooltip={filtered ? "Clear all matching prompts" : scope === "*" ? "Clear all sent prompts" : "Clear this project's history"}
          disabled={busy || !matches.length} onClick={() => filter && onClear(filter)}><LuTrash2/>Clear</button>
      </>}
    </div>
    <div className="mp-rows" ref={list} onScroll={e => {
      const el = e.currentTarget;
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 48 && matches.length > limit) setLimit(limit + 60);
    }}>
      {matches.slice(0,limit).map(entry => {
        const {id} = entry;
        const item = "kind" in entry ? entry : undefined;
        const sent = "source" in entry ? entry : undefined;
        const title = entryTitle(entry);
        const isList = item?.kind === "list";
        const selectedIndex = chosen.findIndex(row => row.id === id);
        const images = item?.images?.reduce((total, row) => total + row.length, 0) ?? 0;
        const meta = [item?.folder, isList && item.prompts.length + " prompts", images && images + (images === 1 ? " image" : " images"), sent?.source === "legacy" ? "Earlier history"
          : scope === "*" && projectName(entry.project), sent && agentLabel(sent.agent), sent && time(sent.at)].filter(Boolean).join(" · ");
        const isOpen = expanded === id;
        const canSend = !isList && !occupied && !/^\s*\//.test(entryText(entry)[0]);
        const sendLabel = isList ? "Open list" : canSend ? "Send" : "Insert for review";
        return <div key={id} data-mp-row={id} className="mp-row" data-current={current === id || undefined}
          data-selected={selectedIndex !== -1 || undefined} data-drop={drop === id || undefined}
          {...promptSurface(terminalId,item ? item.kind === "list" ? "list" : "saved" : "sent",id,item?.pinned)}>
          <div className="mp-line">
            {item && <button className="mp-grip" aria-label={"Reorder " + title} disabled={busy}
              data-tooltip="Drag to reorder or use Alt+Arrow keys"
              onPointerDown={e => {
                if (e.button !== 0) return;
                e.preventDefault(); drag.current = id; e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={e => {
                if (drag.current !== id) return;
                const container = list.current;
                if (container) {
                  const bounds = container.getBoundingClientRect();
                  if (e.clientY < bounds.top + 22) container.scrollTop -= 12;
                  if (e.clientY > bounds.bottom - 22) container.scrollTop += 12;
                }
                setDrop(targetAt(e));
              }}
              onPointerUp={e => {
                if (drag.current !== id) return;
                const to = targetAt(e);
                endDrag();
                if (to && to !== id) reorder(id,to);
              }}
              onKeyDown={e => {
                if (!e.altKey || !["ArrowDown","ArrowUp"].includes(e.key)) return;
                e.preventDefault();
                const to = matches[ids.indexOf(id) + (e.key === "ArrowUp" ? -1 : 1)];
                if (to && "kind" in to && to.pinned === item.pinned) reorder(id,to.id);
              }}
              onLostPointerCapture={endDrag}><LuGripVertical/></button>}
            <button className="mp-select" aria-pressed={selectedIndex !== -1} aria-label={"Select " + title}
              data-tooltip={item ? statusLabel(item) + " · Select for a list" : "Select for a list"}
              disabled={busy} onClick={e => select(id,e.shiftKey)}>
              {selectedIndex !== -1 ? selectedIndex + 1 : item ? <StatusIcon item={item}/> : <LuCircle/>}
            </button>
            <button className="mp-title" onClick={event => choose(event,entry)}
              aria-label={title} disabled={busy}
              data-tooltip={picking || chosen.length ? "Select for list" : active ? "A list is running in this pane" : isList ? "Open in Prompt lists" : "Insert · Ctrl+click to select"}>
              <strong>{item?.pinned && <LuPin/>}{isList && <LuListOrdered/>}{title}</strong>
              {meta && <small title={meta}>{meta}</small>}
            </button>
            {sent && <button aria-label={"Save " + title} data-tooltip="Save prompt" disabled={busy}
              onClick={() => act("saveSent",id)}><LuBookmark/></button>}
            {!picking && !chosen.length && <button aria-label={sendLabel + " " + title} data-tooltip={active ? "A list is running" : sendLabel}
              disabled={busy || active || (!isList && !ready && !occupied)}
              onClick={e => e.ctrlKey || e.shiftKey || e.metaKey ? choose(e,entry) : onUse(entry, canSend)}>
              {isList ? <LuListOrdered/> : <LuArrowUpRight/>}</button>}
            <button aria-expanded={isOpen} aria-label={(isOpen ? "Collapse " : "Preview ") + title}
              onClick={() => setExpanded(isOpen ? "" : id)}><LuChevronDown/></button>
          </div>
          {isOpen && <div className="mp-preview">
            {item && <small>{statusLabel(item)}</small>}
            {entryText(entry).map((text,i) => <div key={i}>
              {isList && <small>Prompt {i + 1}</small>}<pre>{text}</pre>
              <PromptImages images={item?.images?.[i]} number={i+1}/>
            </div>)}
            <div className="mp-actions">
              {item && <>
                <button disabled={busy} onClick={() => act("edit",id)}>Edit</button>
                <button disabled={busy} onClick={() => act("pin",id)}>{item.pinned ? <LuPinOff/> : <LuPin/>}{item.pinned ? "Unpin" : "Pin"}</button>
                <button disabled={busy} onClick={() => act("duplicate",id)}>Duplicate</button>
                <button disabled={busy} onClick={() => act("move",id)}>Move</button>
              </>}
              <button onClick={() => act(item ? "copy" : "copySent",id)}><LuCopy/>Copy</button>
              <button disabled={busy} onClick={() => act(item ? "delete" : "deleteSent",id)}><LuTrash2/>{item ? "Delete" : "Remove"}</button>
            </div>
          </div>}
        </div>;
      })}
      {history.loading ? <div role="status" className="mp-empty">{searchText ? "Searching…" : "Loading sent prompts…"}</div>
        : history.error ? <div role="alert" className="mp-empty">{history.error} <button onClick={history.retry}>Retry</button></div>
        : !matches.length && <div className="mp-empty">
        <strong>{query || scoped.length || (!saved && filtered) ? "No matching prompts" : saved ? "Save a prompt for later" : "No sent prompts yet"}</strong>
        <p>{saved ? "Create one here, save a draft or bookmark a message in Chat." : "Try another project or clear the filters."}</p>
      </div>}
    </div>
    {hasPages && !history.loading && !history.error && <div className="mp-actions">
      <button disabled={!history.offset || busy} onClick={history.previous}>Previous</button>
      <small>{history.offset + 1}–{history.offset + matches.length}{!filtered && " of " + historyCount.toLocaleString()}</small>
      <button disabled={!history.hasNext || busy} onClick={history.next}>Next</button>
    </div>}
    <div className="mp-footer">
      {chosen.length ? <>
        <button onClick={() => {setSelected([]);anchor.current="";}} disabled={busy}><LuX/>Clear</button>
        <small>{chosen.length} selected</small>
        <button className="mp-primary" disabled={busy || active} onClick={() => {onList(chosen);setSelected([]);}}>
          {picking ? "Add to list" : "Review list"} · {count}<LuArrowUpRight/></button>
      </> : picking ? <>
        <small>Select prompts in execution order</small>
        <button disabled={busy} onClick={cancelPicking}>Back to list</button>
      </> : <>
        {saved && <button disabled={!hasDraft || busy} onClick={() => act("saveDraft")}><LuBookmark/>Save draft</button>}
        {!saved && <button aria-label="Sent history settings" disabled={busy} onClick={onSettings}>
          <LuSettings/>{historyLimit ? historyLimit.toLocaleString() + " per project" : "Unlimited"}
        </button>}
        {!hasPages && !history.loading && !history.error && <small>{matches.length} {matches.length === 1 ? "item" : "items"}</small>}
        <small className="mp-shortcut">Ctrl+click to select multiple</small>
      </>}
    </div>
  </>;
}
