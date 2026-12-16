import type { LibraryItem, SentPrompt } from "./prompt-library.ts";
import type { PromptImage } from "./prompt-images.ts";
import { emptyHistory, historySignature, mightContain, mutateHistory, projectKey,
  type HistoryAction, type HistoryState, type SentPage, type SentQuery } from "./sent-history.ts";
import { sentInSession } from "./prompt-workspace.ts";

export interface PromptData extends HistoryState {
  items: LibraryItem[];
}

export interface PromptStorage {
  load(): Promise<PromptData>;
  commit(previous: PromptData, next: PromptData): Promise<void>;
  updateHistory(action: HistoryAction): Promise<HistoryState>;
  querySent(query: SentQuery): Promise<SentPage>;
}

type HistoryMeta = HistoryState & { sequence?: number };
type SentIndex = Omit<SentPrompt, "text" | "ref" | "project" | "at"> & {
  scope: string; time: number; tie: number; signature: Uint32Array;
};

function keyRow(row: SentPrompt, tie: number): SentIndex {
  return { id: row.id, source: row.source, agent: row.agent, terminalId: row.terminalId, sessionId: row.sessionId,
    scope: projectKey(row.project), time: -row.at, tie, signature: historySignature(row.text.toLowerCase()) };
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Keep all index, count and text changes atomic. Only await IDB requests
// inside work so the browser cannot auto-commit between operations.
async function transaction<T>(tx: IDBTransaction, work: () => Promise<T>): Promise<T> {
  const end = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Prompt storage was interrupted."));
  });
  try {
    const [value] = await Promise.all([work(), end]);
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* Already aborted by IndexedDB. */ }
    throw error;
  }
}

function prefixRange(key: string) {
  return IDBKeyRange.bound([key], [key, []]);
}

// Version 1 stored one global array of history IDs next to the saved items.
// Upgrade in bounded batches once. Equal timestamps preserve the old order.
async function upgrade(tx: IDBTransaction) {
  const meta = tx.objectStore("meta");
  const old = await request(meta.get("index"));
  const history = emptyHistory();
  history.migrated = !!old?.migrated;
  const ids = new Map<string, number>((old?.sent ?? []).map((id: string, i: number) => [id, i]));
  const sent = tx.objectStore("sent");
  const index = tx.objectStore("sentIndex");
  const projects = new Map<string, HistoryState["projects"][number]>();
  let range: IDBKeyRange | undefined;
  for (;;) {
    const rows: SentPrompt[] = await request(sent.getAll(range, 128));
    for (const row of rows) {
      const pos = ids.get(row.id);
      if (pos === undefined) throw new Error("Incomplete prompt index");
      ids.delete(row.id);
      const entry = keyRow(row, pos);
      index.add(entry);
      const bucket = projects.get(entry.scope) ?? { project: row.project, count: 0 };
      bucket.count++;
      projects.set(entry.scope, bucket);
    }
    if (rows.length < 128) break;
    range = IDBKeyRange.lowerBound(rows[rows.length-1].id, true);
  }
  if (ids.size) throw new Error("Missing prompt history entries");
  for (const [scope, bucket] of projects) {
    if (bucket.count > history.limit) {
      const keys = await request(index.index("byProject").getAllKeys(prefixRange(scope)));
      for (const key of keys.slice(history.limit)) { sent.delete(key); index.delete(key); }
      bucket.count = history.limit;
    }
  }
  history.projects = [...projects.values()];
  meta.put({ items: old?.items ?? [], revision: old?.revision ?? 0 }, "index");
  meta.put(history, "history");
}

function pageRange(q: SentQuery, after?: number[]) {
  const project = q.scope && q.scope !== "*" ? [q.scope] : [];
  const agent = q.agent ? [q.agent] : [];
  const prefix = [...project, ...agent];
  const index = project.length ? (agent.length ? "byProjectAgent" : "byProject") : (agent.length ? "byAgent" : "byTime");
  let low: IDBValidKey[] = prefix, high: IDBValidKey[] = [...prefix, []];
  if (q.day) {
    const start = new Date(q.day + "T00:00:00");
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    low = [...prefix, 1 - end.getTime()];
    high = [...prefix, -start.getTime(), []];
  }
  if (after) low = [...prefix, ...after];
  return { index, range: IDBKeyRange.bound(low, high, !!after) };
}

async function readPage(db: IDBDatabase, q: SentQuery): Promise<SentPage> {
  const take = Math.max(1, Math.min(256, Math.floor(q.take || 60)));
  const text = q.query?.trim().toLowerCase() ?? "";
  const signature = text ? historySignature(text) : null;
  let after = q.after ? JSON.parse(q.after) as number[] : undefined;
  const page: SentPrompt[] = [];
  let last: number[] | undefined;
  const size = text || q.session ? 192 : take + 1;

  for (;;) {
    q.signal?.throwIfAborted();
    const { index, range } = pageRange(q, after);
    // End the read transaction between batches so searches do not block
    // sending or clearing prompts, even with unlimited retention.
    const tx = db.transaction(["sentIndex", "sent"]);
    const keys = await request(tx.objectStore("sentIndex").index(index).getAll(range, size)) as SentIndex[];
    const candidates = keys.filter(key => {
      if (q.day && !key.time) return false;
      if (q.session && !sentInSession(key, q.session.terminalId, q.session.sessionId)) return false;
      const label = key.agent === "agy" ? "antigravity" : key.agent;
      return !signature || label.includes(text) || mightContain(key.signature, signature);
    });
    const store = tx.objectStore("sent");
    for (let i = 0; i < candidates.length;) {
      q.signal?.throwIfAborted();
      const batch = candidates.slice(i, i + take + 1 - page.length);
      i += batch.length;
      const rows = await Promise.all(batch.map(key => request(store.get(key.id)) as Promise<SentPrompt>));
      for (const [j, row] of rows.entries()) {
        const label = row.agent === "agy" ? "antigravity" : row.agent;
        if (text && !label.includes(text) && !row.text.toLowerCase().includes(text)) continue;
        if (page.length === take) return { rows: page, after: JSON.stringify(last) };
        page.push(row);
        last = [batch[j].time, batch[j].tie];
      }
    }
    if (keys.length < size) return { rows: page };
    const tail = keys[keys.length-1];
    after = [tail.time, tail.tie];
  }
}

function ordered<T extends { id: string }>(rows: T[], ids: string[]): T[] {
  const values = new Map(rows.map(row => [row.id, row]));
  if (new Set(ids).size !== values.size || ids.length !== values.size || ids.some(id => !values.has(id)))
    throw new Error("The prompt index needs repair. Your stored prompts have been preserved.");
  return ids.map(id => values.get(id)!);
}

// Keep history out of the app's localStorage blob. A new send updates only
// the changed records and their order, even when prior prompts are large.
function syncRows<T extends { id: string }>(store: IDBObjectStore, before: T[], after: T[]) {
  if (before === after) return;
  const previous = new Map(before.map(row => [row.id, row]));
  for (const row of after) {
    if (previous.get(row.id) !== row) store.put(row);
    previous.delete(row.id);
  }
  for (const id of previous.keys()) store.delete(id);
}

// Share the pending open as well as the connection. Startup and restoring a
// run can request the database at the same time.
let db: Promise<IDBDatabase> | undefined;
function connect(): Promise<IDBDatabase> {
  if (db) return db;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("made-prompts", 3);
    let blocked = false;
    open.onupgradeneeded = event => {
      if (!event.oldVersion) {
        open.result.createObjectStore("items", { keyPath: "id" });
        open.result.createObjectStore("sent", { keyPath: "id" });
        open.result.createObjectStore("meta");
      }
      if (event.oldVersion < 2) {
        const keys = open.result.createObjectStore("sentIndex", { keyPath: "id" });
        keys.createIndex("byProject", ["scope", "time", "tie"]);
        keys.createIndex("byTime", ["time", "tie"]);
        keys.createIndex("byAgent", ["agent", "time", "tie"]);
        keys.createIndex("byProjectAgent", ["scope", "agent", "time", "tie"]);
        const tx = open.transaction!;
        if (event.oldVersion === 1) void upgrade(tx).catch(() => tx.abort());
      }
      open.result.createObjectStore("runImages", { keyPath: ["runId", "item"] });
    };
    open.onblocked = () => {
      blocked = true;
      reject(new Error("Close other MADE windows and try again."));
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const connection = open.result;
      if (blocked) { connection.close(); return; }
      connection.onclose = connection.onversionchange = () => {
        connection.close();
        if (db === opening) db = undefined;
      };
      resolve(connection);
    };
  });
  db = opening;
  void opening.catch(() => { if (db === opening) db = undefined; });
  return opening;
}

// Keep binary data out of checkpoint JSON. A single transaction replaces
// the entire run, including removal of rows that no longer have attachments.
async function replaceRunImages(runId: string, rows: PromptImage[][]): Promise<void> {
  const tx = (await connect()).transaction("runImages", "readwrite");
  await transaction(tx, async () => {
    const store = tx.objectStore("runImages");
    store.delete(prefixRange(runId));
    rows.forEach((images, item) => {
      if (images.length) store.add({ runId, item, images });
    });
  });
}

export const runImages = {
  save: replaceRunImages,
  async read(runId: string, item: number): Promise<PromptImage[]> {
    const tx = (await connect()).transaction("runImages");
    const row = await request(tx.objectStore("runImages").get([runId, item]));
    return row?.images ?? [];
  },
  remove: (runId: string) => replaceRunImages(runId, []),
};

export function promptDatabase(): PromptStorage {
  let revision = 0;

  return {
    async load() {
      const tx = (await connect()).transaction(["items", "meta"]);
      const [items, meta, history] = await Promise.all([
        request(tx.objectStore("items").getAll()),
        request(tx.objectStore("meta").get("index")),
        request(tx.objectStore("meta").get("history")),
      ]);
      revision = meta?.revision ?? 0;
      return { ...(history ?? emptyHistory()), items: ordered<LibraryItem>(items, meta?.items ?? []) };
    },
    async commit(previous, next) {
      const tx = (await connect()).transaction(["items", "meta"], "readwrite");
      await transaction(tx, async () => {
        const meta = tx.objectStore("meta");
        const current = await request(meta.get("index"));
        if ((current?.revision ?? 0) !== revision) throw new Error("Prompts changed in another window. Try again.");
        syncRows(tx.objectStore("items"), previous.items, next.items);
        meta.put({items: next.items.map(row => row.id), revision: revision + 1}, "index");
      });
      revision++;
    },
    async updateHistory(action) {
      const tx = (await connect()).transaction(["sent", "sentIndex", "meta"], "readwrite");
      return transaction(tx, async () => {
        const meta = tx.objectStore("meta");
        const table = tx.objectStore("sent");
        const index = tx.objectStore("sentIndex");
        const current: HistoryMeta = await request(meta.get("history")) ?? emptyHistory();
        let sequence = current.sequence ?? 0;
        const next = await mutateHistory(current, action, {
          get: id => request(table.get(id)),
          async add(row) {
            table.add(row);
            index.add(keyRow(row, --sequence));
          },
          async remove(id) {
            table.delete(id);
            index.delete(id);
          },
          async clear() {
            table.clear();
            index.clear();
          },
          async oldest(scope, n) {
            const order = index.index("byProject"), range = prefixRange(scope);
            if (n === 1) {
              const cursor = await request(order.openKeyCursor(range, "prev"));
              return cursor ? [String(cursor.primaryKey)] : [];
            }
            const ids = await request(order.getAllKeys(range));
            return ids.slice(-n) as string[];
          },
        });
        if (current !== next) meta.put({ ...next, sequence }, "history");
        return next;
      });
    },
    async querySent(query) {
      return readPage(await connect(), query);
    },
  };
}
