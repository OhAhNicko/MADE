import { emptyHistory, HistoryChanged, type HistoryAction, type HistoryState, type SentQuery } from "./sent-history.ts";
export { SENT_LIMIT, SENT_LIMITS, projectKey, type SentQuery, type SentPage } from "./sent-history.ts";
import { listError } from "./prompt-list.ts";
import { sameImages, validImages, type PromptImage } from "./prompt-images.ts";
import { promptDatabase, type PromptData, type PromptStorage } from "./prompt-library-db.ts";

export type Project = { path: string; serverId?: string };
export type PromptRef = { id: string; version: number };
export type PromptStatus = "sent" | "working" | "done" | "blocked";

export type LibraryItem = PromptRef & {
  project: Project | null;
  kind: "prompt" | "list";
  title: string;
  folder: string;
  pinned: boolean;
  prompts: string[];
  images?: PromptImage[][];
  status?: PromptStatus;
  lastUsed?: number;
  runId?: string;
  runStarted?: number;
};

export type LibraryInput = Pick<LibraryItem, "project" | "kind" | "title" | "folder" | "prompts">
  & Partial<Pick<LibraryItem, "id" | "version" | "pinned" | "images">>;

export interface SentPrompt {
  id: string;
  text: string;
  at: number;
  project: Project | null;
  agent: string;
  terminalId: string;
  sessionId?: string;
  source: "composer" | "list" | "legacy";
  ref?: PromptRef;
}

export interface LibraryState extends HistoryState {
  items: LibraryItem[];
  ready: boolean;
  error?: string;
}

function projectOnly(project: Project | null): Project | null {
  if (project === null) return null;
  if (typeof project?.path !== "string" || !project.path.trim() ||
    (project.serverId !== undefined && typeof project.serverId !== "string")) throw new Error("Invalid project.");
  return project.serverId ? { path: project.path, serverId: project.serverId } : { path: project.path };
}

function savedItem(input: LibraryInput, prior?: LibraryItem): LibraryItem {
  const { kind, prompts } = input;
  const project = projectOnly(input.project);
  if (kind !== "list" && kind !== "prompt") throw new Error("Unknown prompt type.");
  if (!Array.isArray(prompts) || !prompts.length || (kind === "prompt" && prompts.length !== 1)
    || prompts.some(p => typeof p !== "string" || !p.trim())) throw new Error("Enter text for each prompt.");
  if (typeof input.title !== "string" || typeof input.folder !== "string"
    || (input.pinned !== undefined && typeof input.pinned !== "boolean")) throw new Error("Invalid prompt details.");
  const problem = listError(prompts.join("\n\n")) || listError(input.title + "\n" + input.folder);
  if (problem) throw new Error(problem);
  if (input.images !== undefined && (kind !== "list" || !validImages(input.images, prompts.length)))
    throw new Error("Check the images attached to this list.");
  const title = input.title.trim() || prompts[0].trim().split("\n", 1)[0].replace(/^#{1,6}\s+/, "").slice(0, 100);
  const same = prior && prior.kind === kind && prior.prompts.length === prompts.length
    && prior.prompts.every((p, i) => p === prompts[i] && sameImages(prior.images?.[i], input.images?.[i]));
  // Moving or renaming an item keeps the delivery state. A content edit
  // invalidates all outstanding references, even if the text is edited back.
  return {
    ...(same ? prior : { id: prior?.id ?? crypto.randomUUID(), version: (prior?.version ?? 0) + 1 }),
    kind, project, title, folder: input.folder.trim(), pinned: input.pinned ?? prior?.pinned ?? false, prompts,
    images: input.images,
  };
}

function requireItem(items: LibraryItem[], id: string) {
  const item = items.find(row => row.id === id);
  if (!item) throw new Error("This saved prompt no longer exists.");
  return item;
}

function legacyRows(legacy: string[]): SentPrompt[] {
  return legacy.filter(text => typeof text === "string" && text.trim()).map((text, i) => ({
    id: "legacy:" + i, text, at: 0, project: null, agent: "", terminalId: "", source: "legacy",
  }));
}

export function createPromptLibrary(storage: PromptStorage = promptDatabase()) {
  let snapshot: LibraryState = { items: [], ...emptyHistory(), ready: false };
  let records: PromptData | undefined;
  let historyError: string | undefined;
  const listeners = new Set<() => void>();
  let tail = Promise.resolve();

  function publish(state: LibraryState) {
    snapshot = state;
    for (const listener of listeners) listener();
  }

  function failed(error: unknown, history = false): never {
    // Retry from disk after any failed transaction. The old snapshot stays
    // readable, but the UI never displays a write that didn't commit.
    records = undefined;
    const message = error instanceof Error && error.name === "QuotaExceededError"
      ? "No space for prompt data. Free storage and try again."
      : "Could not access prompt storage. " + (error instanceof Error ? error.message : String(error));
    if (history) historyError = "Sent history could not be saved. " + message;
    publish({ ...snapshot, error: historyError ?? message });
    throw new Error(message);
  }

  // Serialize writes from all panes. Queries use their own short-lived
  // read transactions and never hold up delivery or checkpoint updates.
  function enqueue(work: (state: PromptData) => Promise<PromptData>) {
    const operation = tail.then(async () => {
      if (!records) {
        records = await storage.load().catch(failed);
        publish({ ...records, ready: true, error: historyError });
      }
      const next = await work(records);
      if (next === records) return;
      records = next;
      publish({ ...records, ready: true, error: historyError });
    });
    tail = operation.catch(() => {});
    return operation;
  }

  function change(transform: (state: PromptData) => PromptData) {
    return enqueue(async state => {
      const next = transform(state);
      if (next !== state) await storage.commit(state, next).catch(failed);
      return next;
    });
  }

  function history(action?: HistoryAction) {
    return enqueue(async state => {
      if (!action || (action.kind === "migrate" && state.migrated)) return state;
      const updated = await storage.updateHistory(action).catch(async error => {
        if (!(error instanceof HistoryChanged)) return failed(error, action.kind === "record");
        // A different window changed history during the confirmation.
        // Display current counts before the user makes a fresh choice.
        records = await storage.load().catch(failed);
        publish({ ...records, ready: true, error: historyError });
        throw error;
      });
      historyError = undefined;
      return { ...updated, items: state.items };
    });
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    init(legacy?: string[]) {
      return history(legacy ? { kind: "migrate", rows: legacyRows(legacy) } : undefined);
    },
    async querySent(options: SentQuery = {}) {
      await tail;
      if (!records) await history();
      options.signal?.throwIfAborted();
      return storage.querySent(options);
    },
    setLimit(limit: number, approvedCount: number, version?: number) {
      return history({kind: "limit", limit, approvedCount, version});
    },
    clearScope(scope: string | undefined, approvedCount: number, version?: number) {
      return history({kind: "clear", scope, approvedCount, version});
    },
    async save(data: LibraryInput): Promise<LibraryItem> {
      const input = structuredClone(data);
      let item!: LibraryItem;
      await change(state => {
        const previous = input.id === undefined ? undefined : requireItem(state.items, input.id);
        if (previous && input.version !== undefined && input.version !== previous.version)
          throw new Error("Another pane changed this prompt. Reopen it before saving.");
        item = savedItem(input, previous);
        const items = previous ? state.items.map(row => row === previous ? item : row) : [item, ...state.items];
        return { ...state, items };
      });
      return item;
    },
    importItems(data: LibraryInput[]) {
      const inputs = structuredClone(data);
      return change(state => {
        if (!inputs.length) throw new Error("No prompts to import.");
        // Import by value. Imported IDs, statuses and run ownership never
        // overwrite local records, even when re-importing the same file.
        return { ...state, items: [...inputs.map(input => savedItem(input)), ...state.items] };
      });
    },
    remove(id: string) {
      return change(state => ({ ...state, items: state.items.filter(row => row.id !== id) }));
    },
    clearItems() {
      return change(state => ({ ...state, items: [] }));
    },
    pin(id: string, pinned: boolean) {
      return change(state => {
        const item = requireItem(state.items, id);
        return { ...state, items: state.items.map(row => row === item ? { ...row, pinned } : row) };
      });
    },
    reorder(dragId: string, targetId: string) {
      return change(state => {
        if (dragId === targetId) return state;
        const items = [...state.items];
        const from = items.indexOf(requireItem(items, dragId));
        const to = items.indexOf(requireItem(items, targetId));
        items.splice(to, 0, ...items.splice(from, 1));
        return { ...state, items };
      });
    },
    async record(entry: SentPrompt) {
      const row = structuredClone(entry);
      if (row.ref) row.ref = { id: row.ref.id, version: row.ref.version };
      row.project = projectOnly(row.project);
      if (!row.id || !row.text.trim() || !Number.isFinite(row.at)) throw new Error("Invalid sent prompt.");
      await history({kind: "record", row});
    },
    mark(ref: PromptRef, status: PromptStatus, runId?: string, startedAt = Date.now()) {
      return change(state => {
        const item = state.items.find(row => row.id === ref.id && row.version === ref.version);
        if (!item) return state;
        const owned = runId !== undefined && item.runId === runId;
        if (runId && !owned && status !== "working") return state;
        if (!owned && item.runStarted !== undefined && item.runStarted > startedAt) return state;
        if (owned && item.status === status) return state;
        const runStarted = owned ? item.runStarted : startedAt;
        const lastUsed = owned ? item.lastUsed : Date.now();
        const updated = { ...item, status, runId, runStarted, lastUsed };
        return { ...state, items: state.items.map(row => row === item ? updated : row) };
      });
    },
    clearSent(ids?: string[]) {
      return history(ids ? {kind: "remove", ids} : {kind: "clear"});
    },
  };
}

export const library = createPromptLibrary();
