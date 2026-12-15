import { useState } from "react";
import { LuArrowUp } from "react-icons/lu";
import type { QueueController } from "../hooks/usePromptQueue";
import { activeQueue, queueItem, type PromptQueue } from "../lib/prompt-queue";

type Note = { index: number; text: string; status: string };

export function groupNotes(run: PromptQueue | null) {
  const rows = new Map<number, Note[]>();
  const general: Note[] = [];
  if (run) run.notes?.forEach((note, index) => {
    const scoped = note.scope === "prompt";
    const result = run.results[note.item];
    const current = queueItem(run) === note.item;
    const included = run.ended || (result && (result.notesThrough === undefined ? !scoped : index < result.notesThrough));
    const status = included ? "Included" : !current ? (result ? "Follow-up queued" : "Queued")
      : run.steering === index ? "Sending…"
      : !run.sent ? "Queued"
      : index >= (run.sentNotes ?? 0) ? "Queued for this task"
      : run.received ? "Received" : "Sending…";
    const entry = { index, text: note.text, status };
    if (!scoped) { general.push(entry); return; }
    const entries = rows.get(note.item) ?? [];
    entries.push(entry);
    rows.set(note.item, entries);
  });
  return { general, rows };
}

export function QueueNotes({ notes }: { notes?: Note[] }) {
  if (!notes?.length) return null;
  return <div className="mq-notes" aria-live="polite">
    {notes.map(note => <div key={note.index} data-ctx-surface="composer-chat" data-ctx-label={note.text}>
      <small>Note · {note.status}</small>
      <div>{note.text}</div>
    </div>)}
  </div>;
}

export function PromptClarification({ item, run, notes, addNote }: {
  item: number;
  run: PromptQueue;
  notes?: Note[];
  addNote: QueueController["addNote"];
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  // Keep the row mounted across pause/resume so unfinished text survives.
  if (!activeQueue(run)) {
    return notes?.length ? <div className="mq-clarification"><QueueNotes notes={notes}/></div> : null;
  }
  const number = item + 1;
  const current = queueItem(run) === item;
  const action = current ? "Send note" : run.results[item] ? "Queue follow-up" : "Queue note";
  const hint = current ? "Clarify this task before the agent moves on"
    : run.results[item] ? "Revisit this prompt after the current task" : "Include when this prompt starts";
  const disabled = !draft.trim();

  function submit() {
    if (disabled) return;
    try {
      if (!addNote(draft, item)) {
        setError("Could not save your note. Your draft is still here.");
        return;
      }
      setDraft("");
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not add this note.");
    }
  }

  return <div className="mq-clarification">
    <QueueNotes notes={notes}/>
    <div className="mq-note-field">
      <textarea rows={1} value={draft} aria-label={"Clarification for prompt " + number}
        placeholder={"Clarify prompt " + number + " only…"}
        onChange={event => { setDraft(event.target.value); setError(""); }}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            if (!event.repeat) submit();
          } else if (event.key === "Escape") {
            event.currentTarget.closest("details")?.querySelector("summary")?.focus();
          }
        }}/>
      <button type="button" aria-label={action + " for prompt " + number} data-tooltip={hint}
        onClick={submit} disabled={disabled}>
        <LuArrowUp/>{current ? "Send" : "Queue"}{!disabled && " · #" + number}
      </button>
    </div>
    {error && <div role="alert" className="mq-problem">{error}</div>}
  </div>;
}
