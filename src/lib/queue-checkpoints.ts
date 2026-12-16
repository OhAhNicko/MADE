import { inReview, interruptedWork, queueProgress, type PromptQueue } from "./prompt-queue.ts";
import { listError } from "./prompt-list.ts";
import { validCounts } from "./work-handoff.ts";
import { verifiedSuite } from "./queue-evidence.ts";
import { validWorkspace, sameProjectFolder } from "./prompt-git.ts";

// A run can outlive a session or pane id. Partition by workspace, agent and
// backend, then use pane/session identity to select the initial dashboard.
const prefix = (scope: string) => "made.queue.v1:" + scope + ":";
const alias = (scope: string) => "made.queue.checkout:" + scope;

// Keep one checkpoint under the original project. An isolated pane only
// sees its own run, including after a restart. CLI and backend stay fixed.
function withPath(scope: string, path: string) {
  const [_, backend, server, cli] = JSON.parse(scope);
  return JSON.stringify([path, backend, server, cli]);
}
export interface Checkpoint { pane: string; run: PromptQueue; runningIn?: string }

// All workspace panes share the main webview. A live owner, never the
// last persisted pane id, distinguishes running work from a crash recovery.
export const queueOwners = new Map<string, string>();
const activeFolders = new Map<string,string>();
export function folderInUse(path: string) {
  for (const folder of activeFolders.values()) if (sameProjectFolder(folder,path)) return true;
  return false;
}
const listeners = new Set<(id: string, pane?: string) => void>();
export function watchQueues(listener: (id: string, pane?: string) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function runningPane(id: string) {
  for (const [pane, active] of queueOwners) if (active === id) return pane;
}
export function publishQueue(pane: string, run?: PromptQueue) {
  const previous = queueOwners.get(pane);
  if (run && !run.ended && !run.paused) queueOwners.set(pane, run.id);
  else queueOwners.delete(pane);
  if (run?.workspace && !run.ended && !run.paused) activeFolders.set(pane,run.workspace.path);
  else activeFolders.delete(pane);
  const id = run?.id ?? previous;
  if (id) for (const listener of listeners) listener(id, pane);
}

function validRef(ref: { id: string; version: number }) {
  return typeof ref?.id === "string" && !!ref.id && Number.isSafeInteger(ref.version) && ref.version > 0;
}

export function validQueueCheckpoint({ run, pane }: Checkpoint) {
  return typeof pane === "string" && run && /^[a-f0-9-]{36}$/.test(run.id)
    && (run.sessionId === undefined || typeof run.sessionId === "string")
    && (run.pausedSession === undefined || (typeof run.pausedSession === "string" && !!run.sessionId &&
      run.pausedSession.endsWith(":" + run.sessionId) && !!run.paused && !run.sent && !run.ended &&
      !run.checkpoint && run.workspace?.activeItem == null))
    && (run.sourceSessionId === undefined || typeof run.sourceSessionId === "string")
    && (run.pauseCounts === undefined || validCounts(run.pauseCounts))
    && (run.pauseRequested === undefined || typeof run.pauseRequested === "boolean")
    && (run.pauseReceipt === undefined || (typeof run.pauseReceipt === "string" && /^MQ-[a-f0-9]{8}-\d+-\d+$/.test(run.pauseReceipt)))
    && (run.handoff === undefined || (typeof run.handoff === "string" && run.handoff.length <= 4000 && !listError(run.handoff)))
    && (run.correction === undefined || (typeof run.correction === "string" && !listError(run.correction)))
    && (run.choices === undefined || (Array.isArray(run.choices) && run.choices.every(c =>
      Number.isInteger(c?.item) && typeof c.question === "string" && typeof c.selected === "string"
      && Array.isArray(c.alternatives) && c.alternatives.every(option => typeof option === "string")
      && !listError([c.question, c.selected, ...c.alternatives].join("\n")))))
    && Array.isArray(run.prompts) && run.prompts.length > 0
    && (run.context === undefined || (typeof run.context === "string" && run.context.length <= 640 && !listError(run.context)))
    && (run.workspace === undefined ? !run.isolated && !run.checkpoint :
      validWorkspace(run.workspace, run.prompts.length) && run.workspace.isolated === !!run.isolated)
    && (run.checkpoint === undefined || (!!run.checkpoint && run.workspace?.activeItem === run.checkpoint.item
      && !run.sent && !run.ended && Number.isSafeInteger(run.checkpoint.notes)
      && (!run.checkpoint.ended || (!!run.checkpoint.suite && typeof run.checkpoint.suite.body === "string"
        && !listError(run.checkpoint.suite.body) && ["pass", "fail", "blocked"].includes(run.checkpoint.suite.status)))))
    && (run.imageIds === undefined || (Array.isArray(run.imageIds) && run.imageIds.length === run.prompts.length
      && run.imageIds.every(row => Array.isArray(row) && row.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)))))
    && (run.listRef === undefined || validRef(run.listRef))
    && (run.deliveries === undefined || (Array.isArray(run.deliveries) && run.deliveries.length <= run.prompts.length
      && run.deliveries.every(at => at === null || (Number.isSafeInteger(at) && at > 0))))
    && (run.promptRefs === undefined || (Array.isArray(run.promptRefs) && run.promptRefs.length === run.prompts.length
      && run.promptRefs.every(ref => ref === null || validRef(ref))))
    && run.prompts.every(text => typeof text === "string" && text.trim())
    && !listError(run.prompts.join("\n\n"))
    && (run.notes === undefined || (Array.isArray(run.notes)
      && run.notes.every(note => typeof note?.text === "string" && note.text.trim()
        && Number.isInteger(note.item) && note.item >= 0 && note.item <= run.prompts.length
        && (note.scope === undefined || (note.scope === "prompt" && note.item < run.prompts.length)))
      && !listError(run.notes.map(note => note.text).join("\n"))))
    && (run.sentNotes === undefined || (Number.isInteger(run.sentNotes)
      && run.sentNotes >= 0 && run.sentNotes <= (run.notes?.length ?? 0)))
    && Array.isArray(run.results) && run.results.length <= run.prompts.length
    && run.results.every(row => ["done", "blocked"].includes(row?.status)
      && (row.notesThrough === undefined || (Number.isInteger(row.notesThrough)
        && row.notesThrough >= 0 && row.notesThrough <= (run.notes?.length ?? 0)))
      && typeof row.body === "string" && !listError(row.body)
      && (row.recovery === undefined || row.recovery === "attempted" ||
        (row.recovery === "pending" && row.status === "blocked" && !row.unverified && interruptedWork(row.body))))
    && (run.suiteRetried === undefined || (run.suiteRetried === true && inReview(run)))
    && (!inReview(run) || !run.results.some(row => row.recovery === "pending"))
    && (run.revisit === undefined || (!run.ended && queueProgress(run).updates.has(run.revisit)))
    && (!run.ended || !queueProgress(run).updates.size)
    && (!run.suite || (run.results.length === run.prompts.length
      && ["pass", "fail", "blocked"].includes(run.suite.status) && typeof run.suite.body === "string"
      && (run.suite.issue === undefined || typeof run.suite.issue === "string")))
    && !!run.ended === !!run.suite
    && Number.isSafeInteger(run.started) && Number.isSafeInteger(run.itemStarted)
    && Number.isSafeInteger(run.attempt) && run.attempt > 0 && Number.isSafeInteger(run.retries)
    && ["implement", "report", "recover"].includes(run.mode);
}

export function checkpoints(scope: string, storage: Storage = localStorage) {
  const saved: Checkpoint[] = [];
  const linked = storage.getItem(alias(scope));
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || (!key.startsWith(prefix(scope)) && key !== linked)) continue;
    try {
      const row = JSON.parse(storage.getItem(key) ?? "null") as Checkpoint;
      if (!row || !validQueueCheckpoint(row)) continue;
      const ws = row.run.workspace;
      const home = ws?.isolated ? withPath(scope,ws.root) : scope;
      if (key !== prefix(home) + row.run.id ||
          (home !== scope && (!ws?.isolated || withPath(scope,ws.path) !== scope))) continue;
      row.runningIn = runningPane(row.run.id);
      if (row.run.suite) row.run.suite = verifiedSuite(row.run.suite);
      if (!row.runningIn && !row.run.ended && !row.run.paused) {
        row.run.pauseRequested = undefined;
        row.run.paused = "Saved checkpoint. Review the current item before resuming.";
      }
      saved.push(row);
    } catch { /* An incomplete entry must not hide other intact runs. */ }
  }
  return saved.sort((a, b) => b.run.started - a.run.started);
}

export function saveQueue(scope: string, pane: string, run: PromptQueue, storage: Storage = localStorage) {
  const owner = runningPane(run.id);
  if (owner && owner !== pane) throw new Error("This run belongs to another pane.");
  // localStorage replaces a single record atomically. Fail before any PTY
  // dispatch if storage is unavailable or the checkpoint would exceed quota.
  const ws = run.workspace;
  const home = ws?.isolated ? withPath(scope,ws.root) : scope;
  const key = prefix(home) + run.id;
  if (ws?.isolated) {
    const child = withPath(scope,ws.path);
    if (scope !== home && scope !== child) throw new Error("This run belongs to another workspace.");
    if (storage.getItem(alias(child)) !== key) storage.setItem(alias(child), key);
  }
  storage.setItem(key, JSON.stringify({ pane, run }));
}

export function forgetQueue(scope: string, id: string, storage: Storage = localStorage) {
  if (runningPane(id)) return;
  const ws = checkpoints(scope,storage).find(row => row.run.id === id)?.run.workspace;
  if (ws?.isolated) {
    storage.removeItem(alias(withPath(scope,ws.path)));
    storage.removeItem(prefix(withPath(scope,ws.root)) + id);
  } else storage.removeItem(prefix(scope) + id);
  for (const listener of listeners) listener(id);
}
