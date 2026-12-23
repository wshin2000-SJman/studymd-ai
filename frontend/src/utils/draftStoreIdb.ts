/**
 * The browser copy of the unsaved-text journal (IndexedDB: no 5 MB localStorage limit, and
 * it survives a reload or a renderer crash). See utils/drafts.ts. Keeps at most MAX_DRAFTS
 * drafts (oldest dropped) and drops drafts older than 30 days when listed.
 */
import { draftKey, MAX_DRAFT_AGE_MS, MAX_DRAFTS, type Draft, type DraftMeta, type DraftStore } from './drafts.ts';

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
  async remove(rootId, path) {
    await run('readwrite', (s) => s.delete(draftKey(rootId, path)));
  },
  async list(rootId) {
    const rows = (await run<Row[]>('readonly', (s) => s.getAll())) ?? [];
    const cutoff = Date.now() - MAX_DRAFT_AGE_MS;
    const old = rows.filter((r) => r.savedAt < cutoff);
    if (old.length) {
      await run('readwrite', (s) => {
        for (const r of old) s.delete(r.key);
      }).catch(() => {});
    }
    return rows.filter((r) => r.savedAt >= cutoff && r.rootId === rootId).map(meta);
  },
};
