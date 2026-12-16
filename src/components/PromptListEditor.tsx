import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type PointerEvent } from "react";
import { LuArrowDown, LuArrowUp, LuCheck, LuChevronRight, LuFileDown, LuFileUp, LuGripVertical, LuHistory,
  LuImagePlus, LuPlus, LuSave, LuTrash2 } from "react-icons/lu";
import type { QueueController } from "../hooks/usePromptQueue";
import { findAllTerminalLeaves } from "../lib/layout-utils";
import { promptSurface, usePromptActions } from "../lib/menu/prompt-actions";
import { MAX_LIST_BYTES } from "../lib/prompt-list";
import { attachListImages, detachListImage, editListItem, editorProblem, importListItems, moveListItem, pasteBlock,
  type ListItem, type PasteBlock } from "../lib/prompt-list-editor";
import { imageBlob, promptImage } from "../lib/prompt-images";
import { readPromptImages } from "../lib/prompt-image-delivery";
import { pastedImageFiles, readPastedImage } from "../lib/prompt-image-paste";
import ScreenshotsOverlay from "./ScreenshotsOverlay";
import PromptImages from "./PromptImages";
import PromptListTitle from "./PromptListTitle";
import template from "../lib/prompt-list-template.md?raw";
import { confirmAction } from "../lib/prompt-modal";
import { allowsPromptList } from "../lib/composer-permissions";
import { heading, queueProgress, type PromptQueue, type QueueOptions } from "../lib/prompt-queue";
import { runningPane, watchQueues, type Checkpoint } from "../lib/queue-checkpoints";
import { saveMarkdown } from "../lib/queue-markdown";
import type { GitProbe } from "../lib/prompt-git";
import { useAppStore } from "../store";
import { choosePermission, type PermissionTarget } from "./ComposerPermissions";
import "./prompt-list-editor.css";

export type { ListItem };

interface Props {
  queue: QueueController;
  target: PermissionTarget;
  ready: boolean;
  remote: boolean;
  visible: boolean;
  busy: boolean;
  onBusy: (value: boolean) => void;
  close: () => void;
  items: ListItem[];
  onChange: (items: ListItem[]) => void;
  onRun: (items: ListItem[], options: QueueOptions) => Promise<boolean>;
  onSave: (items: ListItem[]) => void;
  onBrowse: (tab: "saved" | "sent") => void;
}

// A 64 KB file can contain thousands of very short items. Bound the number
// of mounted editor controls without limiting what gets saved or run.
const pageSize = 60;

// Keep context menu targets stable through a reorder, even when two rows
// have identical text or refer to the same saved prompt.
const ids = new WeakMap<ListItem, string>();
function rowId(item: ListItem) {
  let id = ids.get(item);
  if (!id) { id = crypto.randomUUID(); ids.set(item, id); }
  return id;
}

export default function PromptListEditor({ queue, target, ready, remote, visible, busy, onBusy,
  close, items, onChange, onRun, onSave, onBrowse }: Props) {
  const { active, run } = queue;
  const [history, setHistory] = useState<Checkpoint[] | null>(null);
  const showingHistory = history !== null;
  const [block, setBlock] = useState<PasteBlock>();
  const [editing, setEditing] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [marked, setMarked] = useState("");
  const [picker, setPicker] = useState("");
  const picking = useRef("");
  const [page, setPage] = useState(0);
  const [team, setTeam] = useState(false);
  const [awake, setAwake] = useState(false);
  const [isolated, setIsolated] = useState(false);
  const [git, setGit] = useState<GitProbe>();
  const [error, setError] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const paste = useRef<HTMLTextAreaElement>(null);
  const edit = useRef<HTMLTextAreaElement>(null);
  const pending = useRef(false);
  const latest = useRef(items);
  const permission = target.state.permission;
  const permitted = isolated || allowsPromptList(permission);
  const keys = useMemo(() => items.map(rowId), [items]);
  const pages = Math.ceil(items.length / pageSize);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const offset = currentPage * pageSize;
  const source = block?.items === items || block?.problem ? block : undefined;
  const showPaste = !items.length || !!source;
  const problem = source?.problem || editorProblem(items);
  const disabled = busy || !!problem || !items.length || (isolated && !git?.available);
  const updating = run && queueProgress(run).updates;
  const remaining = run?.prompts.flatMap((_, i) => run.results[i]?.status !== "done" || updating?.has(i) ? [i] : []);

  useEffect(() => { latest.current = items; }, [items]);
  useEffect(() => {
    if (!visible || showingHistory || active) return;
    let live = true;
    setGit(undefined);
    void queue.probe().then(result => { if (live) setGit(result); });
    return () => { live = false; };
  }, [visible, showingHistory, active, queue.probe]);
  useEffect(() => {
    if (!visible || active || showingHistory) {
      setMarked("");
      setEditing("");
    }
    if (!visible || active) {
      setHistory(null);
      return;
    }
    if (showingHistory) {
      return watchQueues(() => {
        try { setHistory(queue.saved()); }
        catch { setError("Could not refresh saved runs."); }
      });
    }
    paste.current?.focus();
  }, [visible, active, showingHistory, queue.saved]);

  useEffect(() => {
    if (!visible || !editing) return;
    edit.current?.focus();
    edit.current?.scrollIntoView({ block: "nearest" });
  }, [editing, visible]);

  async function perform(task: () => Promise<void>) {
    if (pending.current || busy) return;
    pending.current = true;
    setError("");
    onBusy(true);
    try { await task(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { pending.current = false; onBusy(false); }
  }

  function order(next: ListItem[]) {
    setError("");
    setBlock(source?.problem ? source : undefined);
    onChange(next);
  }

  async function importFile(selected: File) {
    if (selected.size > MAX_LIST_BYTES) throw new Error("Choose a Markdown file up to 64 KB.");
    const bytes = await selected.arrayBuffer();
    if (latest.current !== items || !panel.current) return;
    order(importListItems(items, selected.name, bytes));
  }

  function editRow(id: string) {
    if (!keys.includes(id)) return;
    setMarked(id);
    setEditing(id);
    if (!source?.problem) setBlock(undefined);
  }

  function toggleRow(id: string) {
    if (!keys.includes(id)) return;
    if (editing === id) setEditing("");
    else setExpanded(previous => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
    setMarked(id);
    focusRow(id);
  }

  function changeRow(index: number, text: string) {
    const next = editListItem(items, index, text);
    ids.set(next[index], keys[index]);
    order(next);
  }

  function focusRow(id: string) {
    requestAnimationFrame(() => {
      const el = panel.current?.querySelector<HTMLElement>('[data-ctx-id="' + id + '"]');
      if (!el?.getClientRects().length) return;
      if (!el.contains(document.activeElement))
        (el.querySelector("textarea") ?? el).focus({preventScroll:true});
      const viewport = el.closest(".ple-scroll");
      const tall = viewport && el.offsetHeight > viewport.clientHeight;
      el.scrollIntoView({block: tall ? "start" : "nearest"});
    });
  }

  function updateImages(next: ListItem[], index: number) {
    // Keep the row key through edits. Converting the parsed block to
    // structured rows prevents a later reparse from reassigning images.
    ids.set(next[index], keys[index]);
    order(next);
  }

  async function attach(id: string, files: Blob[], fromPicker = false) {
    const index = keys.indexOf(id);
    if (index < 0) throw new Error("This prompt is no longer in the list.");
    const images = [];
    for (const file of files) images.push(await promptImage(await readPastedImage(file)));
    if (!panel.current || (fromPicker && picking.current !== id)) return;
    if (latest.current !== items) throw new Error("The list changed. Select the prompt again.");
    updateImages(attachListImages(items, index, images), index);
  }

  function pasteImages(event: ClipboardEvent, id: string) {
    const files = pastedImageFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (busy || pending.current || !visible) return;
    setMarked(id);
    void perform(() => attach(id, files)).finally(() => focusRow(id));
  }

  function openPicker(id: string) {
    if (pending.current || busy || !visible || !keys.includes(id)) return;
    setMarked(id);
    setError("");
    onBusy(true);
    picking.current = id;
    setPicker(id);
  }

  function closePicker() {
    picking.current = "";
    setPicker("");
    onBusy(false);
    focusRow(picker);
  }

  function add() {
    const item = { text: "" };
    order([...items, item]);
    setPage(Math.floor(items.length / pageSize));
    setMarked(rowId(item));
    setEditing(rowId(item));
  }

  function remove(id: string) {
    const index = keys.indexOf(id);
    if (index < 0) return;
    void perform(async () => {
      if (!await confirmAction({ title: "Remove prompt " + (index + 1) + " from this list?",
        detail: heading(items[index].text) || "Empty prompt", confirmLabel: "Remove", danger: true })) return;
      if (latest.current !== items || !panel.current) return;
      order(items.filter((_, n) => n !== index));
    });
  }

  function move(from: number, to: number) {
    const next = moveListItem(items, from, to);
    if (next === items) return;
    order(next);
    setPage(Math.floor(to / pageSize));
    // At either end of the list the clicked arrow becomes disabled. Keep
    // keyboard focus on the moved prompt so the next paste stays with it.
    setMarked(keys[from]);
    focusRow(keys[from]);
  }

  const drag = useRef<{ pointer: number; id: string } | null>(null);
  const [drop, setDrop] = useState<number>();
  function destination(event: PointerEvent) {
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-list-index]");
    return row && panel.current?.contains(row) ? Number(row.dataset.listIndex) : undefined;
  }
  function dragOver(event: PointerEvent, index: number) {
    if (drag.current?.pointer !== event.pointerId) return;
    const scroll = event.currentTarget.closest<HTMLElement>(".ple-scroll");
    if (scroll) {
      const { top, bottom } = scroll.getBoundingClientRect();
      if (event.clientY < top + 20) scroll.scrollTop -= 12;
      if (event.clientY > bottom - 20) scroll.scrollTop += 12;
    }
    const to = destination(event);
    setDrop(to !== index ? to : undefined);
  }
  function stopDrag() {
    drag.current = null;
    setDrop(undefined);
  }

  function changePage(next: number) {
    setPage(next);
    setEditing("");
    setMarked("");
    requestAnimationFrame(() => panel.current?.querySelector(".ple-pages")?.scrollIntoView({ block: "start" }));
  }

  const reason = busy ? "Wait for the current action" : "Open the list editor";
  usePromptActions(target.terminalId, "builder", {
    togglePreview: toggleRow,
    attachImage: openPicker,
    remove,
    up: id => move(keys.indexOf(id), keys.indexOf(id) - 1),
    down: id => move(keys.indexOf(id), keys.indexOf(id) + 1),
    copy: id => {
      const row = items[keys.indexOf(id)];
      if (row) void navigator.clipboard.writeText(row.text).catch(() => setError("Could not copy the prompt."));
    },
  }, !visible || busy || active || showingHistory ? { togglePreview: reason, attachImage: reason, up: reason, down: reason, remove: reason, copy: reason } : undefined);

  function switchMode(mode: "auto" | "full" | "check") {
    if (!ready || active || target.blocked) return;
    void perform(() => choosePermission({ ...target, onError: setError }, mode, panel));
  }

  async function start() {
    if (disabled || pending.current || !ready || !permitted || active) return;
    pending.current = true;
    setError("");
    try {
      if (await onRun(items, { team, awake, isolated })) {
        if (latest.current === items) order([]);
        setIsolated(false);
        close();
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { pending.current = false; }
  }

  function toggleHistory() {
    setError("");
    try { setHistory(history ? null : queue.saved()); }
    catch { setError("Could not read saved runs."); }
  }

  function openRun(item: PromptQueue) {
    const owner = runningPane(item.id);
    if (!owner) {
      queue.select(item);
      close();
      return;
    }
    const store = useAppStore.getState();
    const tab = store.tabs.find(t => t.layout && findAllTerminalLeaves(t.layout).some(leaf => leaf.terminalId === owner));
    if (!tab) { setError("The active pane is unavailable."); return; }
    close();
    if (store.activeTabId !== tab.id) store.setActiveTab(tab.id);
    requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("made:focus-terminal", {
      detail: { terminalId: owner, takeFocus: true },
    })));
  }

  function removeRun(item: PromptQueue) {
    void perform(async () => {
      if (!await confirmAction({ title: "Delete this saved run?", detail: heading(item.prompts[0]),
        confirmLabel: "Delete run", danger: true })) return;
      if (!panel.current) return;
      await queue.forget(item.id);
      setHistory(queue.saved());
    });
  }

  return <div ref={panel} className="ple" onFocusCapture={e => {
    if (e.currentTarget.contains(e.target) && !e.target.closest(".ple-row")) setMarked("");
  }}>
    {picker && <ScreenshotsOverlay open overlayKey={"prompt-gallery-" + target.terminalId} onClose={closePicker}
      picker={{label:"Attach to prompt " + (keys.indexOf(picker) + 1),
        onPick: image => attach(picker, [imageBlob(image.dataUri)], true)}}/>}
    {active && run ? <>
      <p>{run.pauseRequested ? queue.notice || "Progress saved. Wait for the agent to stop before closing MADE."
        : "Expand a prompt to clarify just that task. A note in Chat applies to the current and remaining prompts."}</p>
      <footer>
        <button type="button" disabled={!!run.pauseRequested} onClick={() => { queue.pause(); close(); }}>
          {run.pauseRequested ? "Pausing…" : "Pause queue"}
        </button>
        <button type="button" onClick={close}>Back to Chat</button>
      </footer>
    </> : <>
      <header>
        <strong>{history ? "Saved runs" : items.length === 1 ? "1 prompt" : items.length + " prompts"}</strong>
        {!history && <button type="button" disabled={disabled} onClick={() => onSave(items)}>
          <LuSave size={14}/>Save list
        </button>}
        <button type="button" disabled={busy} onClick={toggleHistory}><LuHistory size={14}/>
          {history ? "Editor" : "Saved runs"}
        </button>
      </header>

      {history ? <div className="ple-scroll">
        {!history.length && <p>No saved runs for this workspace and agent.</p>}
        {history.map(({ run: item, runningIn }) => <div key={item.id} className="mq-history-row"
          data-ctx-surface="composer-chat" data-ctx-label={item.prompts[0]}>
          <button type="button" disabled={busy} onClick={() => openRun(item)}>
            <strong>{heading(item.prompts[0])}</strong>
            {item.workspace?.isolated && <small>{item.workspace.dropped ? "Worktree discarded" :
              item.workspace.merged ? "Merged · " + item.workspace.sourceBranch : "Isolated · " + item.workspace.branch}</small>}
            <small>{new Date(item.started).toLocaleString()} · {item.results.length}/{item.prompts.length} · {runningIn
              ? (item.pauseRequested ? "Pausing · Go to pane" : "Running · Go to pane") : item.suite
                ? (item.suite.status === "pass" && !item.workspace?.verificationChanged && item.results.every(r => r.status === "done") ? "Complete" : "Needs review")
                : "Paused"}</small>
          </button>
          {!runningIn && (!item.workspace?.isolated || item.workspace.dropped) && <button type="button" disabled={busy} aria-label="Delete saved run"
            onClick={() => removeRun(item)}><LuTrash2 size={14}/></button>}
        </div>)}
      </div> : <>
        <div className="ple-scroll">
          <div className="ple-mode" role="group" aria-label="Run location">
            <button type="button" aria-pressed={!isolated} disabled={busy} onClick={() => setIsolated(false)}>Current session</button>
            <button type="button" aria-pressed={isolated} disabled={busy || !git?.available}
              data-tooltip={git?.available ? "New branch and agent tab from the last commit" : git?.reason}
              onClick={() => setIsolated(true)}>Isolated worktree</button>
          </div>
          {isolated ? <>
            <p>One agent tab from the last commit on <strong>{git?.branch}</strong>. It forks this chat when supported or carries over a short summary.</p>
            {git?.dirty && <details className="ple-excluded">
              <summary>{git.excludedCount === 1 ? "1 local change excluded" : (git.excludedCount ?? git.excluded?.length) + " local changes excluded"}</summary>
              <p>Use Current session if this list needs these edits.</p>
              {git.excluded?.map(path => <div key={path}>{path}</div>)}
              {!!git.excludedCount && git.excludedCount > (git.excluded?.length ?? 0) && <div>More files in Git status…</div>}
            </details>}
          </> : git && !remote && <p>{git.available
            ? "Keeps this chat and local edits. Changes made while a task runs share its checkpoint."
            : git.reason || "Git checkpoints are unavailable in this folder."}</p>}
          <div className="ple-tools">
            {!showPaste && <button type="button" disabled={busy} onClick={() => {
              setEditing("");
              setBlock({ items, start: items.length, source: "", explicit: false, problem: "" });
              requestAnimationFrame(() => paste.current?.focus());
            }}>Paste prompts</button>}
            <input hidden type="file" ref={file} accept=".md" onChange={event => {
              const selected = event.target.files?.[0];
              event.target.value = "";
              if (selected) void perform(() => importFile(selected));
            }}/>
            <button type="button" disabled={busy} onClick={() => file.current?.click()}><LuFileUp size={14}/>
              {items.length ? "Append .md" : "Import .md"}
            </button>
            <button type="button" disabled={busy} aria-label="Download template" data-tooltip="Download template"
              onClick={() => void perform(() => saveMarkdown("prompt-list-template.md", "Save prompt list template", template))}>
              <LuFileDown size={14}/>Template
            </button>
          </div>
          {showPaste && <>
            <textarea ref={paste} aria-label="Prompts" value={source?.source ?? ""} disabled={busy}
              placeholder={"Fix the empty search state\n\nAdd a clear button"}
              onChange={e => {
                const next = pasteBlock(items, source, e.target.value);
                setError("");
                setBlock(next);
                onChange(next.items);
              }}/>
            <p>{source?.explicit
              ? <>Using explicit dividers. Blank lines stay inside prompts.</>
              : <>Separate prompts with a blank line. Use <code>-</code>, <code>---</code> or <code>—</code> on its own line to keep blank lines inside prompts.</>}</p>
          </>}
          {!!items.length && <p>Click text to edit. To paste an image, select a prompt number and press Ctrl+V.</p>}
          {pages > 1 && <div className="ple-tools ple-pages">
            <button type="button" disabled={busy || currentPage === 0} onClick={() => changePage(currentPage - 1)}>Previous</button>
            <small>{offset + 1}–{Math.min(offset + pageSize, items.length)} of {items.length}</small>
            <button type="button" disabled={busy || currentPage + 1 === pages} onClick={() => changePage(currentPage + 1)}>Next</button>
          </div>}
          {!!items.length && <div role="list" aria-label="Execution order" className="ple-order">
            {items.slice(offset, offset + pageSize).map((item, local) => {
              const index = offset + local;
              const id = keys[index];
              const n = index + 1;
              const selected = id === editing;
              const open = expanded.has(id);
              const action = selected ? "Done editing" : open ? "Collapse" : "Expand";
              return <div key={id} role="listitem" className="ple-row" data-list-index={index} tabIndex={-1}
                data-ctx-preview={selected ? "editing" : open ? "expanded" : undefined}
                data-prompt-image-target={visible && marked === id ? "" : undefined}
                onFocusCapture={() => setMarked(id)}
                onPointerDownCapture={e => {
                  if (busy) return;
                  setMarked(id);
                  if (!(e.target as Element).closest("button:enabled,textarea")) e.currentTarget.focus({preventScroll:true});
                }}
                onPaste={event => pasteImages(event,id)}
                data-ctx-first={index === 0 ? "1" : undefined} data-ctx-last={n === items.length ? "1" : undefined}
                {...promptSurface(target.terminalId, "builder", id)}
                data-drop={drop === index ? (keys.indexOf(drag.current?.id ?? "") < index ? "below" : "above") : undefined}>
                <div className="ple-line">
                  <span className="ple-grip" aria-hidden="true" data-tooltip="Drag to reorder"
                    onPointerDown={e => {
                      if (busy || e.button !== 0 || !e.isPrimary || items.length < 2) return;
                      e.preventDefault();
                      e.currentTarget.setPointerCapture(e.pointerId);
                      drag.current = { pointer: e.pointerId, id };
                    }}
                    onPointerMove={e => dragOver(e, index)}
                    onPointerUp={e => {
                      if (drag.current?.pointer !== e.pointerId) return;
                      const to = destination(e);
                      const from = keys.indexOf(drag.current.id);
                      stopDrag();
                      if (!busy && to !== undefined) move(from, to);
                    }}
                    onPointerCancel={stopDrag} onLostPointerCapture={stopDrag}>
                    <LuGripVertical size={14}/>
                  </span>
                  <button type="button" className="ple-number" disabled={busy} aria-pressed={marked === id}
                    aria-label={"Select prompt " + n + " for image paste"} data-tooltip="Select for Ctrl+V"
                    onClick={() => setMarked(id)}>
                    {(selected || open) && <span>{selected ? "Editing prompt" : "Prompt"}</span>}{n}
                  </button>
                  {!selected && !open && <PromptListTitle text={item.text} number={n} disabled={busy}
                    visible={visible} onEdit={() => editRow(id)}/>}
                  <button type="button" className="ple-toggle" disabled={busy} aria-expanded={selected ? undefined : open}
                    aria-label={action + " prompt " + n} data-tooltip={selected ? action : action + " prompt"}
                    onClick={() => toggleRow(id)}>
                    {selected ? <><LuCheck size={14}/>Done</> : <LuChevronRight size={15}/>}
                  </button>
                  <button type="button" disabled={busy} aria-label={"Add image to prompt " + n}
                    data-tooltip="Add image from gallery" onClick={() => openPicker(id)}><LuImagePlus size={15}/></button>
                  <button type="button" disabled={busy || !index} aria-label={"Move prompt " + n + " up"}
                    data-tooltip="Move up" onClick={() => move(index, index - 1)}><LuArrowUp size={14}/></button>
                  <button type="button" disabled={busy || n === items.length} aria-label={"Move prompt " + n + " down"}
                    data-tooltip="Move down" onClick={() => move(index, index + 1)}><LuArrowDown size={14}/></button>
                  <button type="button" disabled={busy} aria-label={"Remove prompt " + n} data-tooltip="Remove from list"
                    onClick={() => remove(id)}><LuTrash2 size={14}/></button>
                </div>
                {!selected && open && <div className="ple-full">
                  <button type="button" className="ple-text" aria-label={"Edit prompt " + n}
                    disabled={busy} onClick={() => editRow(id)}>{item.text || "Empty prompt"}</button>
                </div>}
                {selected && <textarea ref={edit} aria-label={"Prompt " + n} value={item.text} disabled={busy}
                  placeholder="Type a single prompt. Blank lines stay in this prompt."
                  onChange={event => changeRow(index, event.target.value)}
                  onKeyDown={event => {
                    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                      event.stopPropagation();
                      event.preventDefault();
                      setEditing("");
                      focusRow(id);
                    }
                  }}/>}
                <PromptImages images={item.images} number={n} disabled={busy} onRemove={imageId => {
                  updateImages(detachListImage(items, index, imageId), index);
                  focusRow(id);
                }}/>
              </div>;
            })}
          </div>}
          <div className="ple-tools">
            <button type="button" disabled={busy} onClick={add}><LuPlus size={14}/>Add prompt</button>
            <button type="button" disabled={busy} onClick={() => onBrowse("saved")}>From Saved</button>
            <button type="button" disabled={busy} onClick={() => onBrowse("sent")}>From Sent</button>
            {run && !items.length && <button type="button" disabled={busy} onClick={() => void perform(async () => {
              const indices = remaining?.length ? remaining : run.prompts.map((_, i) => i);
              const rows = await Promise.all(indices.map(async i => ({
                text: run.prompts[i], images: await readPromptImages(run.id, i, run.imageIds?.[i] ?? []),
              })));
              if (latest.current === items && panel.current) order(rows);
            })}>{remaining?.length ? "Edit unfinished prompts" : "Reuse list"}</button>}
          </div>
          <div className="mq-options">
            <label><input type="checkbox" checked={team} disabled={busy} onChange={e => setTeam(e.target.checked)}/>Agent team</label>
            <label><input type="checkbox" checked={awake} disabled={busy} onChange={e => setAwake(e.target.checked)}/>Keep awake</label>
          </div>
          {team && <p>The lead delegates independent work when supported and verifies the result. Otherwise it works solo.</p>}
          {remote && <p>SSH uses visible terminal receipts. Unconfirmed delivery pauses the queue.</p>}
          {remote && items.some(item => item.images?.length) &&
            <p>Images will be uploaded to this SSH host when their prompt runs.</p>}
          <p>{permitted ? "Runs one prompt at a time, then tests the affected features. Runs are saved locally."
            : target.state.permissionBusy ? "Checking permissions…"
            : "Choose Auto or Full access. MADE tries to switch in this conversation and asks before any restart."}</p>
        </div>
        {permitted ? <footer>
          <small>{!ready ? "Check the terminal" : isolated ? (permission === "full" ? "Full access" : "Auto") + " · New worktree" : permission === "auto"
            ? "Auto · Some tools may still ask" : "Full access · Only run trusted prompts"}</small>
          <button type="button" className="mc-list-run" disabled={!ready || disabled} onClick={start}>
            Run {items.length} {items.length === 1 ? "prompt" : "prompts"}
          </button>
        </footer> : <footer>
          <button type="button" className="mc-list-run" disabled={!ready || busy || target.blocked} onClick={() => switchMode("auto")}>Use Auto</button>
          <button type="button" disabled={!ready || busy || target.blocked} onClick={() => switchMode("full")}>Use Full access</button>
          {target.terminalType === "codex" &&
            <button type="button" disabled={!ready || busy || target.blocked} onClick={() => switchMode("check")}>Check mode</button>}
          {!ready && !target.state.permissionBusy && <small>Check the terminal</small>}
        </footer>}
      </>}
    </>}
    {(error || (!showingHistory && !active && problem) || queue.error) &&
      <p role="alert">{error || problem || queue.error}</p>}
  </div>;
}
