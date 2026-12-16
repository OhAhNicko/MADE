import type { PausedWorkspace } from "./work-recovery";

// The handoff itself remains in the verified conversation. Keep just a
// receipt locally. Wait for the disk transaction before offering to quit.
let opening: Promise<IDBDatabase> | undefined;
function database() {
  if (!opening) opening = new Promise<IDBDatabase>((resolve,reject) => {
    const req = indexedDB.open("made-work-pauses", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("sessions");
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); opening = undefined; };
      resolve(req.result);
    };
    req.onblocked = () => { opening = undefined; reject(new Error("Pause storage is in use.")); };
    req.onerror = () => { opening = undefined; reject(req.error); };
  });
  return opening;
}

async function transact<T>(write: boolean, start: (store: IDBObjectStore) => () => T) {
  const db = await database();
  return new Promise<T>((resolve,reject) => {
    const tx = db.transaction("sessions", write ? "readwrite" : "readonly", { durability: "strict" });
    tx.onabort = () => reject(tx.error ?? new Error("Pause storage was interrupted."));
    try {
      const result = start(tx.objectStore("sessions"));
      tx.oncomplete = () => resolve(result());
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

const tokenPattern = /^MP-[0-9a-f]{16}$/;
export function checkpoint(session: string, value?: string) {
  return transact(value !== undefined, store => {
    if (value !== undefined) store.put(value,session);
    const request = store.get(session);
    return () => typeof request.result === "string" && tokenPattern.test(request.result) ? request.result as string : undefined;
  });
}

// Persist an in-flight claim before writing. A crash or delayed receipt
// cannot re-arm a duplicate Resume on the next launch.
export function changeCheckpoint(session: string, expected: string, next?: string) {
  return transact(true,store => {
    const request = store.get(session);
    request.onsuccess = () => {
      if (request.result !== expected) return;
      if (next === undefined) store.delete(session);
      else store.put(next,session);
    };
    return () => request.result === expected;
  });
}
export function readCheckpoint(session: string) {
  return transact(false,store => {
    const request = store.get(session);
    return () => {
      const value = request.result;
      if (typeof value !== "string") return;
      const pending = value.startsWith("resuming:");
      const token = pending ? value.slice(9) : value;
      return tokenPattern.test(token) ? {token,pending} : undefined;
    };
  });
}

// Write the exact set of tabs and immutable prompt-list snapshots in one
// durable transaction. Abort the entire operation on a lost chat receipt.
const workspace = "workspace";
export function saveWorkspace(value: PausedWorkspace) {
  return transact(true,store => {
    for (const owner of value.owners) {
      if (!owner.token) continue;
      const read = store.get(owner.session);
      read.onsuccess = () => { if (read.result !== owner.token) store.transaction.abort(); };
    }
    store.put(value,workspace);
    return () => undefined;
  });
}
export function savedWorkspace() {
  return transact(false,store => {
    const read = store.get(workspace);
    return () => read.result as PausedWorkspace | undefined;
  });
}
export function forgetWorkspace(key: string) {
  return transact(true,store => {
    const read = store.get(workspace);
    read.onsuccess = () => { if (read.result?.key === key) store.delete(workspace); };
    return () => undefined;
  });
}
export function clearWorkPauses() {
  return transact(true,store => { store.clear(); return () => undefined; });
}
