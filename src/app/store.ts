// The last sessions on this phone (design §6.1): IndexedDB, newest 10 kept. Safari may wipe it, so a session worth
// keeping is saved out right away. Every failure here degrades to "not stored", never breaks a measurement.

import type { SessionResult } from "../core/codes";
import type { Recording } from "../session/recording";

export const KEEP = 10;
const DB = "pulse-ppg";
const META = "meta";
const RECORDINGS = "recordings";

export interface StoredMeta {
  id: string;
  created: string;
  source: string;
  camera: string;
  result: SessionResult | null;
  /** The measurement was reset (finger gone > 2 s) and a new attempt followed. */
  restart?: boolean;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(META, { keyPath: "id" });
      req.result.createObjectStore(RECORDINGS);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export async function listSessions(): Promise<StoredMeta[]> {
  const db = await open();
  const all = await request(db.transaction(META).objectStore(META).getAll() as IDBRequest<StoredMeta[]>);
  return all.sort((a, b) => b.created.localeCompare(a.created));
}

export async function putSession(id: string, rec: Recording): Promise<void> {
  const db = await open();
  const meta: StoredMeta = {
    id,
    created: rec.created,
    source: rec.source,
    camera: String(rec.camera_label ?? rec.replay_of ?? ""),
    result: rec.result,
    restart: rec.restart !== undefined,
  };
  const tx = db.transaction([META, RECORDINGS], "readwrite");
  tx.objectStore(META).put(meta);
  tx.objectStore(RECORDINGS).put(rec, id);
  await done(tx);
  const old = (await listSessions()).slice(KEEP);
  if (old.length === 0) return;
  const del = db.transaction([META, RECORDINGS], "readwrite");
  for (const m of old) {
    del.objectStore(META).delete(m.id);
    del.objectStore(RECORDINGS).delete(m.id);
  }
  await done(del);
}

/** Removes every stored session (the owner's «Очистить»). */
export async function clearSessions(): Promise<void> {
  const db = await open();
  const tx = db.transaction([META, RECORDINGS], "readwrite");
  tx.objectStore(META).clear();
  tx.objectStore(RECORDINGS).clear();
  await done(tx);
}

export async function getRecording(id: string): Promise<Recording | undefined> {
  const db = await open();
  return request(db.transaction(RECORDINGS).objectStore(RECORDINGS).get(id) as IDBRequest<Recording | undefined>);
}
