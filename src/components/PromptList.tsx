import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { LuFileUp, LuListOrdered, LuX } from "react-icons/lu";
import type { ChatMessage } from "../lib/composer-turns";
import { allowsPromptList } from "../lib/composer-permissions";
import { restartWithPermission } from "./ComposerPermissions";
import type { ComposerTarget } from "./ComposerPicker";
import { assignment, listError, MAX_LIST_BYTES, observeList, splitPrompts, type ListRun } from "../lib/prompt-list";

export type ListObserver = (messages: ChatMessage[]) => void;

interface Props {
  ref: Ref<ListObserver>;
  storageKey: string;
  target: Pick<ComposerTarget, "terminalId" | "terminalType" | "state" | "sessionId">;
  ready: boolean;
  remote: boolean;
  send: (text: string) => Promise<boolean>;
}

function recall(key: string): ListRun | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (typeof saved?.id === "string" && Array.isArray(saved.prompts) &&
      saved.prompts.every((p: unknown) => typeof p === "string") &&
      saved.outcomes && typeof saved.report === "string") return saved;
  } catch { /* Storage is optional. The transcript still contains the run. */ }
  return null;
}

export default function PromptList({ ref, storageKey, target, ready, remote, send }: Props) {
  const permission = target.state.launchedPermission;
  const permitted = allowsPromptList(permission);
  const confirming = useRef(false);
  const [run, setRun] = useState(() => recall(storageKey));
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(!run);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => messages => {
    setRun(old => old && observeList(old, messages));
  }, []);
  useEffect(() => {
    if (run) {
      try { sessionStorage.setItem(storageKey, JSON.stringify(run)); } catch { /* best effort */ }
    }
  }, [run, storageKey]);
  useEffect(() => {
    if (!open) return;
    (editor.current ?? panel.current)?.focus();
    function dismiss(event: PointerEvent) {
      // The pane restart confirmation is hosted outside the composer.
      if (confirming.current) return;
      if (!panel.current?.contains(event.target as Node) && !toggle.current?.contains(event.target as Node))
        setOpen(false);
    }
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [open, editing]);

  const validation = useMemo(() => listError(draft), [draft]);
  const prompts = useMemo(() => validation ? [] : splitPrompts(draft), [draft, validation]);
  const outcomes = Object.values(run?.outcomes ?? {});
  const progress = run ? `${outcomes.length}/${run.prompts.length} reported` : "";
  const blocked = outcomes.filter(s => s === "BLOCKED").length;
  const status = run ? `${progress}${blocked ? ` · ${blocked} blocked` : ""}` : "";

  async function importFile(selected: File) {
    setBusy(true);
    setError("");
    try {
      if (!/\.md$/i.test(selected.name)) throw new Error("Choose a .md file.");
      if (selected.size > MAX_LIST_BYTES) throw new Error("Choose a Markdown file up to 64 KB.");
      const source = new TextDecoder("utf-8", { fatal: true }).decode(await selected.arrayBuffer());
      const next = draft.trim() ? draft + "\n---\n" + source : source;
      const problem = listError(next);
      if (problem) throw new Error(problem);
      if (!splitPrompts(source).length) throw new Error("This file has no prompts.");
      setDraft(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read the file.");
    } finally { setBusy(false); }
  }

  async function switchMode(mode: "auto" | "full") {
    if (confirming.current || busy || !ready) return;
    confirming.current = true;
    setBusy(true);
    try {
      await restartWithPermission(target, mode, panel);
    } finally {
      confirming.current = false;
      setBusy(false);
    }
  }

  async function start() {
    if (busy || !ready || !permitted || !prompts.length) return;
    setBusy(true);
    setError("");
    try {
      const next: ListRun = { id: crypto.randomUUID().slice(0, 8), prompts, outcomes: {}, report: "" };
      if (!await send(assignment(next))) {
        setError("Check the agent terminal before trying again.");
        return;
      }
      setRun(next);
      setDraft("");
      setEditing(false);
      setOpen(false);
    } catch { setError("Could not confirm submission. Check the terminal before retrying."); }
    finally { setBusy(false); }
  }

  function close() {
    setOpen(false);
    toggle.current?.focus();
  }

  return <>
    <button type="button" ref={toggle} aria-label="Prompt list" aria-expanded={open}
      data-tooltip={status ? "Prompt list · " + status : "Run a prompt list"}
      onClick={() => setOpen(!open)}><LuListOrdered size={16}/></button>
    {open && <div ref={panel} data-mc-popup data-ctx-surface="composer-chat"
      data-ctx-label={editing ? draft : run?.report || run?.prompts.join("\n---\n")}
      className="mc-list" tabIndex={-1} role="dialog" aria-label="Prompt list"
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Escape") { event.preventDefault(); close(); }
      }}>
      <header><strong>Prompt list</strong>
        {run && <button disabled={busy} onClick={() => { setEditing(!editing); setError(""); }}>
          {editing ? "Last run" : "New list"}
        </button>}
        <button aria-label="Close prompt list" onClick={close}><LuX size={15}/></button>
      </header>
      {editing ? <>
        <p>Separate prompts with <code>---</code> on its own line.</p>
        <textarea ref={editor} aria-label="Prompts" value={draft} disabled={busy}
          placeholder={"Fix the empty search state\n---\nAdd a clear button"}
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
          <button disabled={busy || !draft.trim()} onClick={() => {
            editor.current?.focus();
            setDraft(draft.trimEnd() + "\n---\n");
          }}>Add prompt</button>
        </footer>
        {!!prompts.length && <ol>{prompts.map((text, index) =>
          <li key={index}><span title={text}>{text.split("\n", 1)[0]}</span></li>)}</ol>}
        {permitted ? <>
          <p>This agent works in order, continues independent tasks and tests affected features.</p>
          <footer>
            <small>{!ready ? "Check the terminal" : permission === "auto"
              ? "Auto · Some tools may still ask" : "Full access · Only run trusted prompts"}</small>
            <button className="mc-list-run" disabled={!ready || busy || !prompts.length} onClick={start}>
              Run {prompts.length} {prompts.length === 1 ? "prompt" : "prompts"}
            </button>
          </footer>
        </> : <>
          <p>Prompt lists require Auto or Full access. Restart this pane to switch modes. The setting stays active for later messages in this pane.</p>
          <footer>
            <button className="mc-list-run" disabled={!ready || busy} onClick={() => switchMode("auto")}>Use Auto</button>
            <button disabled={!ready || busy} onClick={() => switchMode("full")}>Use Full access</button>
            {!ready && <small>Check the terminal</small>}
          </footer>
        </>}
      </> : run && <>
        <p role="status">{remote ? "Check the SSH terminal for progress and results." : status}</p>
        <ol>{run.prompts.map((text, index) => <li key={index}>
          <span title={text}>{text.split("\n", 1)[0]}</span>
          <small>{run.outcomes[index + 1]?.toLowerCase()}</small>
        </li>)}</ol>
        {run.report ? <>
          <button onClick={async () => {
            try { await navigator.clipboard.writeText(run.report); setError(""); }
            catch { setError("Select the report text to copy it manually."); }
          }}>Copy report</button>
          <pre>{run.report}</pre>
        </> : !remote &&
          <p>Updates from agent replies in Chat. Check the terminal for approvals or missing updates.</p>}
        {!draft && <footer><button onClick={() => {
          setDraft(run.prompts.filter((_, i) => run.outcomes[i + 1] !== "DONE").join("\n---\n") || run.prompts.join("\n---\n"));
          setEditing(true);
        }}>{run.prompts.every((_, i) => run.outcomes[i + 1] === "DONE") ? "Reuse list" : "Edit unfinished prompts"}</button></footer>}
      </>}
      {(error || (editing && validation)) && <p role="alert">{error || validation}</p>}
    </div>}
  </>;
}
