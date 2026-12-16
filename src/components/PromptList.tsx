import { useEffect, useMemo, useRef, useState } from "react";
import { LuListOrdered, LuX } from "react-icons/lu";
import { useAppStore } from "../store";
import { serverById } from "../lib/cli-availability";
import { projectDisplayName } from "../store/recentProjectsSlice";
import { usePromptLibrary } from "../hooks/usePromptLibrary";
import { library, projectKey, type LibraryInput, type LibraryItem, type Project, type PromptRef, type SentPrompt, type SentQuery } from "../lib/prompt-library";
import { clearSentPrompts, matchingCleanup } from "../lib/clear-sent-prompts";
import { requestSettingsSection } from "../lib/settings-section";
import { exportPrompts, fillVariables, importPrompts, MAX_BUNDLE_BYTES, templateVariables } from "../lib/prompt-workspace";
import { promptSurface, usePromptActions, type PromptAction } from "../lib/menu/prompt-actions";
import { savePromptExport } from "../lib/queue-markdown";
import { imageRows, sameImages } from "../lib/prompt-images";
import { confirmAction } from "../lib/prompt-modal";
import type { QueueOptions } from "../lib/prompt-queue";
import type { QueueController } from "../hooks/usePromptQueue";
import type { PermissionTarget } from "./ComposerPermissions";
import PromptBrowser, { agentLabel, entryText, type Entry } from "./PromptBrowser";
import { PromptForm, VariableForm, type ProjectChoice } from "./PromptForms";
import PromptListEditor, { type ListItem } from "./PromptListEditor";
import "./prompts.css";

type Tab = "saved" | "sent" | "lists";
const tabs: Record<Tab,string> = { saved:"Saved", sent:"Sent", lists:"Prompt lists" };
type Operation = { items: ListItem[]; send: boolean; options?: QueueOptions; sessionId?: string };
type Edit = { title: string; initial: LibraryInput; builder?: boolean };

interface Props {
  queue: QueueController;
  target: PermissionTarget;
  ready: boolean;
  remote: boolean;
  project: Project;
  draft: string;
  current: boolean;
  hasAttachments: boolean;
  usePrompt: (text: string, send: boolean, source?: PromptRef) => Promise<void>;
}

function reference(item: LibraryItem): PromptRef { return { id:item.id, version:item.version }; }

export default function PromptList({ queue, target, ready, remote, project, draft, current, hasAttachments, usePrompt: applyPrompt }: Props) {
  const { terminalId, terminalType, sessionId } = target;
  const { active, run } = queue;
  const state = usePromptLibrary();
  const recent = useAppStore(s => s.recentProjects);
  const home = projectKey(project);
  const [scope,setScope] = useState(home);
  const [tab,setTab] = useState<Tab>("saved");
  const [picking,setPicking] = useState(false);
  const [open,setOpen] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [focusSearch,setFocusSearch] = useState(0);
  const [edit,setEdit] = useState<Edit>();
  const [operation,setOperation] = useState<Operation>();
  const [items,setItems] = useState<ListItem[]>([]);
  const [sourceList,setSourceList] = useState<LibraryItem>();
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const sentPage = useRef<SentPrompt[]>([]);
  const occupied = !!draft || hasAttachments;
  const viewingList = tab === "lists" && !edit && !operation;

  function projectName(p: Project | null) {
    if (!p) return "Global";
    const name = projectDisplayName(recent, p.path, p.serverId) || p.path;
    return p.serverId ? name + " · " + (serverById(p.serverId)?.name ?? p.serverId) : name;
  }
  const projects = useMemo(() => {
    const choices = new Map<string,ProjectChoice>();
    function add(p: Project | null) {
      const key = projectKey(p);
      if (choices.has(key)) return;
      choices.set(key, {key,project:p,label:projectName(p) + (key === home ? " · Current" : "")});
    }
    add(project);
    add(null);
    for (const p of recent) add({path:p.path, serverId:p.serverId});
    for (const row of state.items) add(row.project);
    for (const row of state.projects) add(row.project);
    if (edit) add(edit.initial.project);
    const all = [...choices.values()];
    const counts = new Map<string, number>();
    for (const {label} of all) counts.set(label, (counts.get(label) ?? 0) + 1);
    return all.map(choice => counts.get(choice.label)! > 1 && choice.project
      ? {...choice,label:choice.label + " · " + choice.project.path} : choice);
  }, [home, recent, state.items, state.projects, edit]);
  const projectScope = projects.find(p => p.key === scope);
  const historyCount = state.projects.reduce((sum, p) =>
    sum + (scope === "*" || projectKey(p.project) === scope ? p.count : 0), 0);
  useEffect(() => {
    if (state.ready && scope !== "*" && !projectScope) setScope(home);
  }, [state.ready, scope, projectScope, home]);
  const destination = projectScope ? projectScope.project : project;
  const sorted = useMemo(() => [...state.items].sort((a,b) => Number(b.pinned)-Number(a.pinned)),[state.items]);

  function close() {
    setOpen(false);
    setPicking(false);
    setOperation(undefined);
    setNotice("");
    setError("");
    toggle.current?.focus();
  }
  function historySettings() {
    close();
    const app = useAppStore.getState();
    if (!app.settingsPanelOpen) {
      useAppStore.setState({ sidebarOpen: false, devServerPanelOpen: false });
      app.setSettingsPanelOpen(true);
    }
    requestSettingsSection("prompts");
  }
  function browse(next: Tab, forList = false) {
    setTab(next);
    setPicking(forList);
    if (next === "sent" && scope === "global") setScope(home);
    setError("");
    setNotice("");
    setFocusSearch(n => n + 1);
  }
  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (busy || pending.current || panel.current?.contains(event.target as Node) || toggle.current?.contains(event.target as Node)) return;
      setOpen(false);
      setPicking(false);
      setOperation(undefined);
    }
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [open,busy]);

  useEffect(() => {
    if (!current) return;
    function search(event: Event) {
      if (!toggle.current?.getClientRects().length || event.defaultPrevented) return;
      const owner = document.activeElement?.closest<HTMLElement>("[data-composer][data-terminal-id]");
      if (owner && owner.dataset.terminalId !== terminalId) return;
      event.preventDefault();
      if (busy || edit || operation) {setOpen(true);return;}
      if (open && tab === "sent") { close(); return; }
      browse("sent");
      setScope("*");
      setOpen(true);
    }
    window.addEventListener("made:open-sent-prompts", search);
    return () => window.removeEventListener("made:open-sent-prompts", search);
  }, [current, busy, edit, operation, open, tab, terminalId]);

  async function perform(task: () => Promise<void>) {
    if (pending.current || busy) return;
    pending.current = true;
    setBusy(true);setError("");setNotice("");
    try { await task(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { pending.current = false;setBusy(false); }
  }
  function newPrompt(text = "", fromChat = false) {
    if (busy || edit || operation) return;
    setOpen(true);
    setError(""); setNotice("");
    setEdit({title:"Save prompt",initial:{kind:"prompt", title:"", folder:"",
      prompts:[text],project:fromChat ? project : destination}});
  }
  function editItem(item: LibraryItem, move = false) {
    setError("");setNotice("");
    setEdit({title: (move ? "Move " : "Edit ") + (item.kind === "list" ? "list" : "prompt"),initial:item});
  }
  function saveList(rows: ListItem[]) {
    setEdit({title:"Save reusable list",builder:true,initial:{kind:"list",project,title:"",folder:"",
      prompts:rows.map(row => row.text), images:imageRows(rows)}});
    setError("");setNotice("");
  }
  function save(input: LibraryInput) {
    void perform(async () => {
      const saved = await library.save(input);
      if (edit?.builder) {
        setSourceList(saved);
        setItems(old => saved.prompts.map((text,i) => ({
          text, images:saved.images?.[i], ref:old[i]?.text === text ? old[i].ref : undefined,
        })));
      } else {
        setTab("saved");
        setScope(projectKey(saved.project));
      }
      setEdit(undefined);
      setNotice(saved.kind === "list" ? "List saved" : "Prompt saved");
    });
  }
  function addToList(entries: Entry[]) {
    if (active || busy || !entries.length) return;
    const additions = entries.flatMap(row => entryText(row).map((text,i) => ({
      images: "kind" in row ? row.images?.[i] : undefined,
      text, ref: "kind" in row ? (row.kind === "prompt" ? reference(row) : undefined) : row.ref,
    })));
    const first = entries[0];
    setSourceList(!items.length && entries.length === 1 && "kind" in first && first.kind === "list" ? first : undefined);
    setItems(old => [...old,...additions]);
    browse("lists");
    if (items.length) setNotice("Added to the current list");
  }
  async function execute(op: Operation, values: Record<string,string>) {
    if (active || !current || op.sessionId !== sessionId || !target.state.isCurrent())
      throw new Error("The current conversation changed. Reopen the prompt in the intended pane.");
    const prompts = fillVariables(op.items.map(item => item.text), values);
    if (op.options) {
      const sameList = sourceList && sourceList.prompts.length === prompts.length
        && op.items.every((item,i) => item.text === sourceList.prompts[i] && sameImages(item.images, sourceList.images?.[i]));
      const refs = op.items.map(item => item.ref ?? null);
      setBusy(true);
      try {
        const started = ready && await queue.start(prompts, {
          ...op.options, listRef:sameList ? reference(sourceList) : undefined,
          promptRefs:refs.some(Boolean) ? refs : undefined,
        }, imageRows(op.items));
        if (!started) throw new Error("Check the agent input and permissions before running.");
        setSourceList(undefined);
      } finally { setBusy(false); }
    } else await applyPrompt(prompts[0], op.send, op.items[0].ref);
  }
  async function request(op: Operation) {
    if (templateVariables(op.items.map(item => item.text)).length) {
      setOperation(op);setError("");setNotice("");
      return false;
    }
    await execute(op,{});
    return true;
  }
  function applyEntry(entry: Entry, send: boolean) {
    if ("kind" in entry && entry.kind === "list") {addToList([entry]);return;}
    const ref = "kind" in entry ? reference(entry) : entry.ref;
    void perform(async () => {
      if (await request({items:[{text:entryText(entry)[0],ref}],send,sessionId})) close();
    });
  }
  async function clearHistory(target: SentQuery | SentPrompt) {
    const filtered = "id" in target || target.query || target.agent || target.day || target.session;
    const cleanup = filtered ? await matchingCleanup(target) : undefined;
    const count = cleanup?.count ?? historyCount;
    if (!count) return;
    const location = scope === "*" ? "all projects" : projectName(destination);
    if (!await confirmAction({
      title: count === 1 ? "Remove this sent prompt?" : "Clear " + count.toLocaleString() + " sent prompts?",
      detail: (filtered ? "Remove matching history from " : "Remove all sent history from ") + location +
        ". Saved prompts, lists and conversation transcripts stay intact.",
      danger: true, confirmLabel: count === 1 ? "Remove" : "Clear history",
    })) return;
    if (cleanup) await cleanup.clear();
    else await clearSentPrompts({scope, count, version: state.historyVersion});
  }
  async function load(file: File) {
    if (file.size > MAX_BUNDLE_BYTES) throw new Error("Choose a prompt library up to 8 MB.");
    const rows = importPrompts(await file.text(), destination);
    if (!await confirmAction({title:"Import " + rows.length + " items?",detail:"Add copies to " + projectName(destination) +
      ". Existing prompts stay intact.",confirmLabel:"Import"})) return;
    await library.importItems(rows);
    setNotice("Imported " + rows.length + " items");
  }

  // Both the preview and the desktop menu resolve the latest row by ID.
  function saved(action: (row: LibraryItem) => void) {
    return (id: string) => {
      const row = library.getSnapshot().items.find(item => item.id === id);
      if (row) action(row);
    };
  }
  function sent(action: (row: SentPrompt) => void) {
    return (id: string) => {
      const row = sentPage.current.find(item => item.id === id);
      if (row) action(row);
    };
  }
  const handlers: Partial<Record<PromptAction, (id: string) => void>> = {
    new: () => newPrompt(),
    saveDraft: () => newPrompt(draft, true),
    saveChat: text => newPrompt(text, true),
    insert: saved(row => applyEntry(row, false)),
    useList: saved(row => addToList([row])),
    edit: saved(row => editItem(row)),
    move: saved(row => editItem(row, true)),
    copy: saved(row => perform(() => navigator.clipboard.writeText(row.prompts.join("\n\n---\n\n")))),
    pin: saved(row => perform(() => library.pin(row.id, !row.pinned))),
    duplicate: saved(row => perform(async () => {
      const { project, folder, title, kind, prompts, images } = row;
      await library.save({ project, folder, title: title + " (copy)", kind, prompts, images });
      setNotice("Copy saved");
    })),
    delete: saved(row => perform(async () => {
      if (await confirmAction({ title: row.kind === "list" ? "Delete this list?" : "Delete this prompt?",
        detail: row.title, danger: true, confirmLabel: "Delete" })) await library.remove(row.id);
    })),
    insertSent: sent(row => applyEntry(row, false)),
    saveSent: sent(row => newPrompt(row.text)),
    copySent: sent(row => perform(() => navigator.clipboard.writeText(row.text))),
    deleteSent: sent(row => perform(() => clearHistory(row))),
  };
  const editing = busy || !!edit || !!operation;
  const blocked = editing ? "Finish editing first" : active ? "A list is running in this pane" : "";
  usePromptActions(terminalId, "library", handlers, {
    ...(editing ? Object.fromEntries(Object.keys(handlers).map(k=>[k,"Finish editing first"])) : {}),
    ...(!draft.trim() ? {saveDraft:"Write a draft in the composer first"} : {}),
    ...(blocked ? {insert:blocked,insertSent:blocked,useList:blocked} : {}),
  });

  return <>
    <button type="button" ref={toggle} aria-label="Prompts" aria-expanded={open}
      data-tooltip={active && run ? "Prompts · " + run.results.length + "/" + run.prompts.length + " reported" : "Prompts"}
      onClick={() => {
        if (open) {if (!busy) close();return;}
        setOpen(true);setError("");setNotice("");
        if (active && !edit) setTab("lists");
      }}><LuListOrdered size={16}/></button>
    <div hidden={!open} ref={panel} data-mc-popup={open ? "" : undefined}
      {...promptSurface(terminalId,"panel")} className="mp-panel" role="dialog" aria-label="Prompts"
      onKeyDown={e => {
        if (!e.currentTarget.contains(e.target as Node)) return;
        e.stopPropagation();
        if (e.key !== "Escape" || busy || e.nativeEvent.isComposing) return;
        e.preventDefault();
        if (edit || operation) {setEdit(undefined);setOperation(undefined);setError("");}
        else close();
      }}>
      <div className="mp-heading">
        <strong>Prompts</strong>
        <div className="mp-spacer"/>
        {!edit && !operation && tab !== "lists" &&
          <select aria-label="Browse project" value={scope} disabled={busy} onChange={e => {
            setScope(e.target.value); setError(""); setNotice("");
          }}>
            <option value="*">All projects</option>
            {projects.filter(p => tab === "saved" || p.project).map(p =>
              <option key={p.key} value={p.key} title={p.project?.path}>{p.label}</option>)}
          </select>}
        <button aria-label="Close prompts" disabled={busy} onClick={close}><LuX/></button>
      </div>
      {!edit && !operation && <div className="mp-tabs">
        {(Object.keys(tabs) as Tab[]).map(t => <button key={t} aria-pressed={tab === t}
          disabled={busy} onClick={() => browse(t)}>{tabs[t]}{t === "lists" && items.length > 0 && !active ? " · " + items.length : ""}</button>)}
      </div>}
      {edit && <PromptForm title={edit.title} initial={edit.initial} projects={projects} busy={busy}
        folders={[...new Set(state.items.map(i=>i.folder).filter(Boolean))].sort()}
        onSave={save} onCancel={() => {setEdit(undefined);setError("");}}/>}
      {operation && <VariableForm prompts={operation.items.map(row => row.text)} busy={busy}
        action={operation.options ? "Run list" : operation.send && !occupied ? "Send" : "Insert"}
        submit={values => void perform(async () => {
          await execute(operation,values);
          if (operation.options) setItems([]);
          close();
        })} cancel={() => {setOperation(undefined);setError("");}}/>}
      {open && !edit && !operation && tab !== "lists" && <PromptBrowser key={tab + scope} tab={tab}
        entries={sorted} scope={scope} project={project}
        sentPage={sentPage} historyVersion={state.historyVersion} historyCount={historyCount}
        historyLimit={state.limit} onSettings={historySettings}
        terminalId={terminalId} sessionId={sessionId} agent={terminalType} projectName={projectName}
        busy={busy || !state.ready} active={active} ready={ready} hasDraft={!!draft.trim()} occupied={occupied}
        picking={picking} cancelPicking={()=>browse("lists")}
        focusSearch={focusSearch} act={(action,id="")=>handlers[action]?.(id)} onUse={applyEntry}
        onList={addToList} reorder={(from,to) => void perform(()=>library.reorder(from,to))}
        onImport={()=>file.current?.click()} onExport={rows=>void perform(async () => {
          if (rows.some(row => row.images?.some(images => images.length)) && !await confirmAction({
            title:"Export prompt text only?", detail:"Attached images stay on this device. The JSON file will contain only prompt text and organization.",
            confirmLabel:"Export text",
          })) return;
          await savePromptExport(exportPrompts(rows));
        })}
        onClear={filter=>void perform(()=>clearHistory(filter))}/>}
      <input hidden ref={file} type="file" accept=".json,application/json" onChange={e=>{
        const chosen=e.target.files?.[0]; e.target.value="";
        if(chosen)void perform(()=>load(chosen));
      }}/>
      <div className="mc-list" hidden={!open || !viewingList}>
        <PromptListEditor {...{queue,target,ready,remote,items,busy,close}} visible={open && viewingList} onBusy={setBusy}
          onChange={next=>{setItems(next);if(!next.length)setSourceList(undefined);}}
          onRun={(rows,options)=>request({items:rows,options,send:false,sessionId})}
          onSave={saveList} onBrowse={next=>browse(next,true)}/>
      </div>
      {active && tab !== "lists" && !edit && !operation && <small className="mp-status">This pane is running a list. You can still organize prompts.</small>}
      {scope !== home && tab !== "lists" && !edit && !operation &&
        <small className="mp-status">Using prompts in {projectName(project)} · {agentLabel(terminalType)}</small>}
      {!!(error || notice || state.error) && <div role={error || state.error ? "alert" : "status"} className="mp-status">{error || state.error || notice}</div>}
    </div>
  </>;
}
