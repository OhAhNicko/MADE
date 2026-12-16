import type { ChatMessage } from "./composer-turns";
import { mergeMessages } from "./composer-images.ts";

export interface MediaTarget {
  cli: string;
  backend: string;
  sessionId?: string;
  projectPath: string;
  distro: string | null;
}

export const mediaScope = (target: MediaTarget) =>
  JSON.stringify([target.backend, target.distro, target.projectPath, target.cli, target.sessionId]);

export type Gallery = { cursor: string; rows: ChatMessage[] };
export type IndexPage = Gallery & { reset: boolean; complete: boolean; scanned: number; offset: number; size: number };
type Bucket = "galleries" | "thumbnails";
const limits = { galleries: 64, thumbnails: 2400 };
let opening: Promise<IDBDatabase> | undefined;
let clearing = false;

function database(): Promise<IDBDatabase> {
  if (opening) return opening;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("made-chat-media", 1);
    req.onupgradeneeded = () => {
      for (const bucket of ["galleries", "thumbnails"]) {
        req.result.createObjectStore(bucket).createIndex("time", "time");
      }
    };
    req.onblocked = req.onerror = () => reject(new Error("Chat image cache unavailable."));
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      resolve(db);
    };
  });
  opening = pending;
  pending.catch(() => { opening = undefined; });
  return pending;
}

async function get<T>(bucket: Bucket, key: string): Promise<T | undefined> {
  try {
    const db = await database();
    if (clearing) return;
    return await new Promise<T | undefined>((resolve, reject) => {
      const request = db.transaction(bucket).objectStore(bucket).get(key);
      request.onsuccess = () => resolve(request.result?.value);
      request.onerror = () => reject(request.error);
    });
  } catch { return; }
}

async function put(bucket: Bucket, key: string, value: Gallery | string) {
  try {
    const db = await database();
    if (clearing) return;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(bucket, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const store = tx.objectStore(bucket);
      store.put({ time: Date.now(), value }, key);
      const count = store.count();
      count.onsuccess = () => {
        let remove = count.result - limits[bucket];
        if (remove <= 0) return;
        const oldest = store.index("time").openKeyCursor();
        oldest.onsuccess = () => {
          const cursor = oldest.result;
          if (!cursor || remove-- <= 0) return;
          store.delete(cursor.primaryKey);
          if (remove > 0) cursor.continue();
        };
      };
    });
  } catch { /* Quota or disabled storage must not block chat. */ }
}

export async function clearChatMedia() {
  const db = await database();
  clearing = true;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["galleries", "thumbnails"], "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(new Error("Could not clear the chat image cache."));
      tx.objectStore("galleries").clear();
      tx.objectStore("thumbnails").clear();
    });
    // Clear Data reloads the app. Ignore late writes from this window.
  } catch (error) { clearing = false; throw error; }
}

export async function readThumbnail(key: string) {
  const value = await get<string>("thumbnails", key);
  return typeof value === "string" && value.length <= 64 * 1024 &&
    /^data:image\/(?:webp|png|jpeg);base64,/.test(value) ? value : undefined;
}

export function storeThumbnail(key: string, thumbnail: string) {
  if (thumbnail.length <= 64 * 1024) return put("thumbnails", key, thumbnail);
}

// Strip everything except on-demand image references. Never persist the
// prompt, tool result, clipboard data URI or a working copy in this index.
function locations(rows: ChatMessage[]): ChatMessage[] {
  return rows.filter(r => r.images?.length).map(row => ({
    role: row.role, id: row.id, codexView: row.codexView, text: "",
    images: row.images!.map(({ path, source, revision }) => ({ path, source, revision })),
  }));
}

export function seedGallery(scope: string, snapshot: Gallery) {
  const rows = mergeMessages([], locations(snapshot.rows));
  void put("galleries", scope, { cursor: snapshot.cursor, rows });
  return rows;
}

export async function indexGallery(
  scope: string, page: (cursor: string) => Promise<IndexPage>, stale: () => boolean,
  onProgress: (rows: ChatMessage[], complete: boolean) => void,
) {
  const saved = await get<Gallery>("galleries", scope);
  let rows = Array.isArray(saved?.rows) ? locations(saved.rows) : [];
  let cursor = Array.isArray(saved?.rows) && typeof saved?.cursor === "string" ? saved.cursor : "";
  let lastSave = 0;
  let lastPaint = 0;
  while (!stale()) {
    // A cached gallery is never published before the verified backend
    // accepts its checkpoint, including after a file replacement.
    const batch = await page(cursor);
    if (stale() || !batch.cursor || !Array.isArray(batch.rows)) return;
    if (batch.reset) rows = [];
    if (batch.rows.length) rows = mergeMessages(rows, locations(batch.rows));
    const now = Date.now();
    if (batch.complete || now - lastPaint > 350) {
      onProgress(rows, batch.complete);
      lastPaint = now;
    }
    if (batch.cursor !== cursor && (batch.complete || now - lastSave > 1500)) {
      await put("galleries", scope, { cursor: batch.cursor, rows });
      lastSave = now;
    }
    if (batch.complete || cursor === batch.cursor) return;
    cursor = batch.cursor;
    // Leave room for newly selected originals and the foreground chat poll.
    await new Promise(resolve => setTimeout(resolve, 12));
  }
}
