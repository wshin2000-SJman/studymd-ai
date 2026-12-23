/**
 * The browser copy of the unsaved-text journal (IndexedDB: no 5 MB localStorage limit, and
 * it survives a reload or a renderer crash). See utils/drafts.ts. Keeps at most MAX_DRAFTS
 * drafts (oldest dropped, logged); drafts never expire by age. A delete checks the stored
 * text's hash and deletes in the same transaction, so another tab's newer text stays.
 */
import { draftKey, MAX_DRAFTS, type Draft, type DraftMeta, type DraftStore } from './drafts.ts';

const DB_NAME = 'mtl-drafts';
const STORE = 'drafts';

type Row = Draft & { key: string };

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB is not available'));
        return;
      }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const db = req.result;
        // Another tab upgrading, or the browser closing it: open again next time.
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IndexedDB is blocked'));
    });
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        let result: T | undefined;
        const req = work(tx.objectStore(STORE));
        if (req) req.onsuccess = () => (result = req.result);
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('aborted'));
      })
  );
}

function meta(r: Row): DraftMeta {
  const m: DraftMeta = { rootId: r.rootId, path: r.path, savedAt: r.savedAt };
  if (r.baseHash) m.baseHash = r.baseHash;
  return m;
}

async function trimToCap(): Promise<void> {
  const count = await run<number>('readonly', (s) => s.count());
  if ((count ?? 0) <= MAX_DRAFTS) return;
  const rows = (await run<Row[]>('readonly', (s) => s.getAll())) ?? [];
  rows.sort((a, b) => a.savedAt - b.savedAt);
  const extra = rows.slice(0, rows.length - MAX_DRAFTS);
  console.warn(`[drafts] more than ${MAX_DRAFTS} unsaved-text copies in this browser: dropped the ${extra.length} oldest`);
  await run('readwrite', (s) => {
    for (const r of extra) s.delete(r.key);
  });
}

export const idbDraftStore: DraftStore = {
  async put(d) {
    const row: Row = { ...d, key: draftKey(d.rootId, d.path) };
    await run('readwrite', (s) => s.put(row));
    await trimToCap().catch(() => {});
  },
  async get(rootId, path) {
    const row = await run<Row>('readonly', (s) => s.get(draftKey(rootId, path)));
    if (!row) return null;
    const { key: _key, ...d } = row;
    return d;
  },
  async remove(rootId, path, textHashes) {
    const key = draftKey(rootId, path);
    await run('readwrite', (s) => {
      const req = s.get(key);
      req.onsuccess = () => {
        const row = req.result as Row | undefined;
        if (row?.textHash && textHashes.includes(row.textHash)) s.delete(key);
      };
    });
  },
  async list(rootId) {
    const rows = (await run<Row[]>('readonly', (s) => s.getAll())) ?? [];
    return rows.filter((r) => r.rootId === rootId).map(meta);
  },
};
