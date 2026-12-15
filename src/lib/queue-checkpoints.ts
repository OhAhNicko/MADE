import type { PromptQueue } from "./prompt-queue.ts";
import { listError } from "./prompt-list.ts";

// A run can outlive a session or pane id. Partition by workspace, agent and
// backend, then use pane/session identity to select the initial dashboard.
const prefix = (scope: string) => "made.queue.v1:" + scope + ":";
export interface Checkpoint { pane: string; run: PromptQueue }

function valid({ run, pane }: Checkpoint) {
  return typeof pane === "string" && run && /^[a-f0-9-]{36}$/.test(run.id)
    && Array.isArray(run.prompts) && run.prompts.length > 0
    && run.prompts.every(text => typeof text === "string" && text.trim())
    && !listError(run.prompts.join("\n\n"))
    && (run.notes === undefined || (Array.isArray(run.notes)
      && run.notes.every(note => typeof note?.text === "string" && note.text.trim()
        && Number.isInteger(note.item) && note.item >= 0 && note.item <= run.prompts.length)
      && !listError(run.notes.map(note => note.text).join("\n"))))
    && (run.sentNotes === undefined || (Number.isInteger(run.sentNotes)
      && run.sentNotes >= 0 && run.sentNotes <= (run.notes?.length ?? 0)))
    && Array.isArray(run.results) && run.results.length <= run.prompts.length
    && run.results.every(row => ["done", "blocked"].includes(row?.status)
      && typeof row.body === "string" && !listError(row.body))
    && (!run.suite || (run.results.length === run.prompts.length
      && ["pass", "fail", "blocked"].includes(run.suite.status) && typeof run.suite.body === "string"))
    && !!run.ended === !!run.suite
    && Number.isSafeInteger(run.started) && Number.isSafeInteger(run.itemStarted)
    && Number.isSafeInteger(run.attempt) && run.attempt > 0 && Number.isSafeInteger(run.retries)
    && ["implement", "report", "recover"].includes(run.mode);
}

export function checkpoints(scope: string, storage: Storage = localStorage) {
  const saved: Checkpoint[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix(scope))) continue;
    try {
      const row = JSON.parse(storage.getItem(key) ?? "null") as Checkpoint;
      if (!row || !valid(row) || key !== prefix(scope) + row.run.id) continue;
      if (!row.run.ended && !row.run.paused)
        row.run.paused = "Saved checkpoint. Review the current item before resuming.";
      saved.push(row);
    } catch { /* An incomplete entry must not hide other intact runs. */ }
  }
  return saved.sort((a, b) => b.run.started - a.run.started);
}

export function saveQueue(scope: string, pane: string, run: PromptQueue, storage: Storage = localStorage) {
  // localStorage replaces a single record atomically. Fail before any PTY
  // dispatch if storage is unavailable or the checkpoint would exceed quota.
  storage.setItem(prefix(scope) + run.id, JSON.stringify({ pane, run }));
}

export function forgetQueue(scope: string, id: string, storage: Storage = localStorage) {
  storage.removeItem(prefix(scope) + id);
}

// Keep active panes out of automatic hibernation during long tool calls and
// quota waits. Never attach a second runner to the same checkpoint.
export const queueOwners = new Map<string, string>();
