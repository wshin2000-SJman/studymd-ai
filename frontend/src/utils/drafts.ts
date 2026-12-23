/**
 * Unsaved text journal (S-M6). Text that has not reached the disk is kept in two places: the
 * browser's IndexedDB (fast, survives a reload or a renderer crash) and the server's
 * `<data_dir>/drafts/` (survives a closed window and a lost browser profile). A draft is
 * per note (notes folder id + relative path) and is deleted after a successful save of the
 * same text or when the user discards it on the recovery prompt.
 *
 * Kept framework-free: the stores are injected, so the logic is tested without a browser.
 */

export type Draft = {
  rootId: string;
  path: string;
  text: string;
  /** The note's hash when the text was typed on top of it (see `base_hash` of a save). */
  baseHash?: string;
  /** Milliseconds since the epoch. */
  savedAt: number;
};

export type DraftMeta = Omit<Draft, 'text'>;

export interface DraftStore {
  put(d: Draft): Promise<void>;
  get(rootId: string, path: string): Promise<Draft | null>;
  remove(rootId: string, path: string): Promise<void>;
  /** Drafts of one notes folder, without needing their text. */
  list(rootId: string): Promise<DraftMeta[]>;
}

export const DRAFT_INTERVAL_MS = 2000;
export const MAX_DRAFTS = 200;
export const MAX_DRAFT_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function draftKey(rootId: string, path: string): string {
  return `${rootId}\n${path}`;
}

/**
 * Writes and deletes drafts in order (a delete never overtakes an earlier write). Each store
 * fails on its own: the server being gone never stops the IndexedDB copy, and the other way
 * round. The same text is not written to a store twice in a row.
 */
export class DraftJournal {
  private chain: Promise<void> = Promise.resolve();
  /** Per store: key -> text last written there successfully. */
  private written: Map<string, string>[];
  private stores: DraftStore[];
  private now: () => number;
  /** Best-effort copy to the server (store 1 and up) while the page is being hidden or closed. */
  private beacon?: (d: Draft) => boolean;

  constructor(stores: DraftStore[], now: () => number = () => Date.now(), beacon?: (d: Draft) => boolean) {
    this.stores = stores;
    this.now = now;
    this.beacon = beacon;
    this.written = stores.map(() => new Map());
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const next = this.chain.then(job, job);
    this.chain = next.catch(() => {});
    return this.chain;
  }

  /** Waits until every write and delete asked for so far is done. */
  idle(): Promise<void> {
    return this.chain;
  }

  write(d: Omit<Draft, 'savedAt'>): Promise<void> {
    const draft: Draft = { ...d, savedAt: this.now() };
    const key = draftKey(d.rootId, d.path);
    return this.enqueue(async () => {
      await Promise.all(
        this.stores.map(async (store, i) => {
          if (this.written[i].get(key) === draft.text) return;
          try {
            await store.put(draft);
            this.written[i].set(key, draft.text);
          } catch {
            // that store is unavailable now; the next write tries again
          }
        })
      );
    });
  }

  remove(rootId: string, path: string): Promise<void> {
    const key = draftKey(rootId, path);
    return this.enqueue(async () => {
      await Promise.all(
        this.stores.map(async (store, i) => {
          this.written[i].delete(key);
          try {
            await store.remove(rootId, path);
          } catch {
            // a stale copy is harmless: recovery drops a draft equal to the note on disk
          }
        })
      );
    });
  }

  /** A rename or move: the note's draft follows it to the new path. */
  rename(rootId: string, oldPath: string, newPath: string): Promise<void> {
    return this.enqueue(async () => {
      await Promise.all(
        this.stores.map(async (store, i) => {
          try {
            const d = await store.get(rootId, oldPath);
            if (!d) return;
            await store.put({ ...d, path: newPath });
            this.written[i].set(draftKey(rootId, newPath), d.text);
            await store.remove(rootId, oldPath);
            this.written[i].delete(draftKey(rootId, oldPath));
          } catch {
            // left where it was: recovery still offers it
          }
        })
      );
    });
  }

  /**
   * The page is being hidden or closed: no time to wait. Starts the writes at once (the
   * first store, IndexedDB, usually finishes; the beacon carries small texts to the server).
   */
  flushNow(d: Omit<Draft, 'savedAt'>): void {
    const draft: Draft = { ...d, savedAt: this.now() };
    const key = draftKey(d.rootId, d.path);
    this.stores.forEach((store, i) => {
      if (this.written[i].get(key) === draft.text) return;
      if (i > 0 && this.beacon) {
        if (this.beacon(draft)) this.written[i].set(key, draft.text);
        return;
      }
      store.put(draft).then(
        () => this.written[i].set(key, draft.text),
        () => {}
      );
    });
  }
}

/** A draft that differs from its note: `disk` is null when the note no longer exists. */
export type Recoverable = {
  draft: Draft;
  disk: { text: string; hash: string } | null;
  /** The note changed on disk since the draft was typed on top of it. */
  changed: boolean;
};

/**
 * Drafts of the notes folder `rootId` whose text differs from the note on disk (newest
 * first; for each note the newest copy of all stores). Drafts equal to the note are deleted
 * quietly. `readNote` answers null when the note is gone and throws when it can't tell
 * (that draft is kept for later). `onlyPath` checks one note.
 */
export async function findRecoverable(deps: {
  rootId: string;
  stores: DraftStore[];
  readNote: (path: string) => Promise<{ text: string; hash: string } | null>;
  onlyPath?: string;
}): Promise<Recoverable[]> {
  const newest = new Map<string, { meta: DraftMeta; store: number }>();
  for (let i = 0; i < deps.stores.length; i++) {
    let metas: DraftMeta[];
    if (deps.onlyPath !== undefined) {
      const one = await deps.stores[i].get(deps.rootId, deps.onlyPath).catch(() => null);
      metas = one ? [one] : [];
    } else {
      metas = await deps.stores[i].list(deps.rootId).catch(() => [] as DraftMeta[]);
    }
    for (const meta of metas) {
      if (meta.rootId !== deps.rootId) continue;
      const key = draftKey(meta.rootId, meta.path);
      const seen = newest.get(key);
      if (!seen || meta.savedAt > seen.meta.savedAt) newest.set(key, { meta, store: i });
    }
  }
  const out: Recoverable[] = [];
  const order = [...newest.values()].sort((a, b) => b.meta.savedAt - a.meta.savedAt);
  for (const { meta, store } of order) {
    let draft = await deps.stores[store].get(meta.rootId, meta.path).catch(() => null);
    for (let i = 0; !draft && i < deps.stores.length; i++) {
      draft = await deps.stores[i].get(meta.rootId, meta.path).catch(() => null);
    }
    if (!draft) continue;
    let disk: { text: string; hash: string } | null;
    try {
      disk = await deps.readNote(meta.path);
    } catch {
      continue; // can't tell now (server busy, folder missing): keep it for later
    }
    if (disk && disk.text === draft.text) {
      await Promise.all(deps.stores.map((s) => s.remove(meta.rootId, meta.path).catch(() => {})));
      continue;
    }
    out.push({ draft, disk, changed: disk !== null && (!draft.baseHash || draft.baseHash !== disk.hash) });
  }
  return out;
}

/**
 * Name of a "Save as a new note" copy next to `path`: `<name> (되살린 글).md`,
 * `(되살린 글 2)`, ... (`(recovered)`, `(recovered 2)` in English). `n` counts from 1.
 */
export function recoveredNoteName(path: string, lang: 'ko' | 'en', n: number): string {
  const stem = path.replace(/\.md$/i, '');
  const label = lang === 'ko' ? '되살린 글' : 'recovered';
  return `${stem} (${n <= 1 ? label : `${label} ${n}`}).md`;
}

/** Creates a new note with `text` under the first free recovered name. Throws when none is free. */
export async function saveAsNewNote<T>(deps: {
  path: string;
  text: string;
  lang: 'ko' | 'en';
  create: (name: string, text: string) => Promise<T>;
  isTaken: (err: unknown) => boolean;
}): Promise<T> {
  for (let n = 1; n <= 100; n++) {
    try {
      return await deps.create(recoveredNoteName(deps.path, deps.lang, n), deps.text);
    } catch (err) {
      if (!deps.isTaken(err)) throw err;
    }
  }
  throw new Error('no_free_name');
}

/**
 * "Restore into the note": only when the note is still the version the text was typed on
 * (its hash equals the draft's `baseHash`). The save keeps the replaced text as an earlier
 * version first (the server does that for a save with a reason). 'changed': the note changed
 * since (or a save conflict says so); 'missing': it is gone. Other errors are thrown.
 */
export async function restoreIntoNote(deps: {
  draft: Draft;
  readNote: (path: string) => Promise<{ text: string; hash: string } | null>;
  save: (text: string, baseHash: string) => Promise<void>;
  isConflict: (err: unknown) => boolean;
  isMissing: (err: unknown) => boolean;
}): Promise<'restored' | 'changed' | 'missing'> {
  const disk = await deps.readNote(deps.draft.path);
  if (!disk) return 'missing';
  if (!deps.draft.baseHash || disk.hash !== deps.draft.baseHash) return 'changed';
  try {
    await deps.save(deps.draft.text, disk.hash);
  } catch (err) {
    if (deps.isConflict(err)) return 'changed';
    if (deps.isMissing(err)) return 'missing';
    throw err;
  }
  return 'restored';
}
