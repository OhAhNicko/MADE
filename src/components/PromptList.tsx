import { useEffect, useMemo, useRef, useState } from "react";
import { LuFileDown, LuFileUp, LuHistory, LuListOrdered, LuTrash2, LuX } from "react-icons/lu";
import template from "../lib/prompt-list-template.md?raw";
import { saveMarkdown } from "../lib/queue-markdown";
import { allowsPromptList } from "../lib/composer-permissions";
import { confirmAction } from "../lib/prompt-modal";
import { heading, type PromptQueue } from "../lib/prompt-queue";
import { runningPane, watchQueues, type Checkpoint } from "../lib/queue-checkpoints";
import { findAllTerminalLeaves } from "../lib/layout-utils";
import { useAppStore } from "../store";
import { appendPrompts, editablePrompts, listError, MAX_LIST_BYTES, parsePromptList, splitPrompts } from "../lib/prompt-list";
import type { QueueController } from "../hooks/usePromptQueue";
import { choosePermission, type PermissionTarget } from "./ComposerPermissions";

interface Props {
  queue: QueueController;
  target: PermissionTarget;
  ready: boolean;
  remote: boolean;
}

export default function PromptList({ queue, target, ready, remote }: Props) {
  const { run, active } = queue;
  const [history, setHistory] = useState<Checkpoint[] | null>(null);
  const showingHistory = history !== null;
  const [team, setTeam] = useState(false);
  const [awake, setAwake] = useState(false);
  const permission = target.state.permission;
  const permitted = allowsPromptList(permission);
  const confirming = useRef(false);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!open) return;
    if (!showingHistory && !active) editor.current?.focus();
    else panel.current?.focus();
    function dismiss(event: PointerEvent) {
      if (confirming.current) return;
      if (!panel.current?.contains(event.target as Node) && !toggle.current?.contains(event.target as Node))
        setOpen(false);
    }
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [open, showingHistory, active]);

  useEffect(() => {
    if (!open || !showingHistory) return;
    return watchQueues(() => {
      try { setHistory(queue.saved()); }
      catch { setError("Could not refresh saved lists."); }
    });
  }, [open, showingHistory, queue.saved]);

  const validation = useMemo(() => listError(draft), [draft]);
  const { prompts, explicit } = useMemo(() => parsePromptList(validation ? "" : draft), [draft, validation]);

  async function downloadTemplate() {
    setBusy(true);
    setError("");
    try { await saveMarkdown("prompt-list-template.md", "Save prompt list template", template); }
    catch (e) { setError("Could not save the template. " + String(e)); }
    finally { setBusy(false); }
  }

  async function importFile(selected: File) {
    setBusy(true);
    setError("");
    try {
      if (!/\.md$/i.test(selected.name)) throw new Error("Choose a .md file.");
      if (selected.size > MAX_LIST_BYTES) throw new Error("Choose a Markdown file up to 64 KB.");
      const source = new TextDecoder("utf-8", { fatal: true }).decode(await selected.arrayBuffer());
      const next = appendPrompts(draft, source);
      const problem = listError(next);
      if (problem) throw new Error(problem);
      if (!splitPrompts(source).length) throw new Error("This file has no prompts.");
      setDraft(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read the file.");
    } finally { setBusy(false); }
  }

  async function switchMode(mode: "auto" | "full" | "check") {
    if (confirming.current || busy || !ready) return;
    confirming.current = true;
    setBusy(true);
    try {
      await choosePermission({ ...target, onError: setError }, mode, panel);
    } finally {
      confirming.current = false;
      setBusy(false);
    }
  }

  function start() {
    if (busy || !ready || !permitted || !prompts.length || active) return;
    try {
      if (queue.start(prompts, { team, awake })) {
        setDraft("");
        setError("");
        setOpen(false);
      }
    } catch (e) { setError(String(e)); }
  }

  function showHistory() {
    try { setHistory(queue.saved()); }
    catch { setError("Could not read saved lists."); }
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

  async function remove(item: PromptQueue) {
    confirming.current = true;
    try {
      if (await confirmAction({ title: "Delete this saved run?", detail: heading(item.prompts[0]),
        confirmLabel: "Delete run", danger: true })) {
        queue.forget(item.id);
        showHistory();
      }
    } catch { setError("Could not remove the saved run."); }
    finally { confirming.current = false; }
  }

  function close() {
    setOpen(false);
    toggle.current?.focus();
  }

  const remaining = run?.prompts.filter((_, i) => run.results[i]?.status !== "done");
  return <>
    <button type="button" ref={toggle} aria-label="Prompt list" aria-expanded={open}
      data-tooltip={run ? `Prompt list · ${run.results.length}/${run.prompts.length} reported` : "Run a prompt list"}
      onClick={() => { setOpen(!open); setHistory(null); }}><LuListOrdered size={16}/></button>
    {open && <div ref={panel} data-mc-popup data-ctx-surface="composer-chat" data-ctx-label={draft}
      className="mc-list" tabIndex={-1} role="dialog" aria-label="Prompt list"
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Escape") { event.preventDefault(); close(); }
      }}>
      <header><strong>{history ? "Saved runs" : "Prompt list"}</strong>
        {!active && <button disabled={busy} onClick={() => history ? setHistory(null) : showHistory()}>
          <LuHistory size={14}/>{history ? "Editor" : "Saved runs"}
        </button>}
        <button aria-label="Close prompt list" onClick={close}><LuX size={15}/></button>
      </header>
      {history ? <>
        {!history.length && <p>No saved runs for this workspace and agent.</p>}
        {history.map(({ run: item, runningIn }) => <div key={item.id} className="mq-history-row">
          <button data-ctx-label={item.prompts[0]} onClick={() => openRun(item)}>
            <strong>{heading(item.prompts[0])}</strong>
            <small>{new Date(item.started).toLocaleString()} · {item.results.length}/{item.prompts.length} · {runningIn
              ? "Running · Go to pane" : item.suite
                ? (item.suite.status === "pass" && item.results.every(r => r.status === "done") ? "Complete" : "Needs review")
                : "Paused"}</small>
          </button>
          {!runningIn && <button aria-label="Delete saved run" onClick={() => remove(item)}><LuTrash2 size={14}/></button>}
        </div>)}
      </> : active && run ? <>
        <p>Send a note in Chat to clarify the current task and remaining prompts. Pausing stops new prompts after the current turn.</p>
        <footer><button onClick={() => { queue.pause(); close(); }}>Pause queue</button>
          <button onClick={close}>Back to Chat</button></footer>
      </> : <>
        <p>{explicit
          ? <>Using <code>---</code> or <code>—</code> as dividers. Blank lines stay inside prompts.</>
          : <>Leave a blank line between prompts. To keep blank lines inside prompts, use <code>---</code> or <code>—</code> on its own line.</>}</p>
        <textarea ref={editor} aria-label="Prompts" value={draft} disabled={busy}
          placeholder={"Fix the empty search state\n\nAdd a clear button"}
          onChange={event => { setDraft(event.target.value); setError(""); }}/>
        <input hidden type="file" ref={file} accept=".md" onChange={event => {
          const selected = event.target.files?.[0];
          event.target.value = "";
          if (selected) void importFile(selected);
        }}/>
        <footer>
          <button disabled={busy} onClick={() => file.current?.click()}><LuFileUp size={14}/>
            {draft.trim() ? "Append .md" : "Import .md"}
          </button>
          <button type="button" disabled={busy} onClick={downloadTemplate}>
            <LuFileDown size={14}/>Download template
          </button>
          <button disabled={busy || !draft.trim()} onClick={() => {
            editor.current?.focus();
            setDraft(appendPrompts(draft));
          }}>Add prompt</button>
        </footer>
        {!!prompts.length && <ol>{prompts.map((text, index) =>
          <li key={index}><span title={text}>{heading(text)}</span></li>)}</ol>}
        {run && !draft && <footer><button onClick={() => {
          setDraft(editablePrompts(remaining?.length ? remaining : run.prompts));
        }}>{remaining?.length ? "Edit unfinished prompts" : "Reuse list"}</button></footer>}
        <div className="mq-options">
          <label><input type="checkbox" checked={team} onChange={e => setTeam(e.target.checked)}/>Agent team</label>
          <label><input type="checkbox" checked={awake} onChange={e => setAwake(e.target.checked)}/>Keep awake</label>
        </div>
        {team && <p>The lead delegates independent work when supported and verifies the result. Otherwise it works solo.</p>}
        {remote && <p>SSH uses visible terminal receipts. Unconfirmed delivery pauses the queue.</p>}
        {permitted ? <>
          <p>Runs here one prompt at a time, then tests affected features. The agent makes routine choices and saves alternatives locally for review.</p>
          <footer>
            <small>{!ready ? "Check the terminal" : permission === "auto"
              ? "Auto · Some tools may still ask" : "Full access · Only run trusted prompts"}</small>
            <button className="mc-list-run" disabled={!ready || busy || !prompts.length} onClick={start}>
              Run {prompts.length} {prompts.length === 1 ? "prompt" : "prompts"}
            </button>
          </footer>
        </> : <>
          <p>{target.state.permissionBusy ? "Checking permissions…" :
            "Choose Auto or Full access. MADE tries to switch in this conversation and asks before any restart."}</p>
          <footer>
            <button className="mc-list-run" disabled={!ready || busy} onClick={() => switchMode("auto")}>Use Auto</button>
            <button disabled={!ready || busy} onClick={() => switchMode("full")}>Use Full access</button>
            {target.terminalType === "codex" &&
              <button disabled={!ready || busy} onClick={() => switchMode("check")}>Check mode</button>}
            {!ready && !target.state.permissionBusy && <small>Check the terminal</small>}
          </footer>
        </>}
      </>}
      {(error || validation || queue.error) && <p role="alert">{error || validation || queue.error}</p>}
    </div>}
  </>;
}
