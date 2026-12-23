/**
 * Unsaved text journal (S-M6). Text that has not reached the disk is kept in two places: the
 * browser's IndexedDB (fast, survives a reload or a renderer crash) and the server's
 * `<data_dir>/drafts/` (survives a closed window and a lost browser profile). A draft is
 * per note (notes folder id + relative path).
 *
 * Deletes are conditional: a store deletes a draft only when its text is one the caller
 * names (by SHA-256): the text just saved, the texts the user dealt with on the recovery
 * prompt, or a text this window wrote itself. Another window's newer text for the same note
 * is never deleted. Drafts never expire by age; only the 200-draft cap drops the oldest.
 *
 * Kept framework-free: the stores are injected, so the logic is tested without a browser.
 */
import { sha256Hex, sha256HexAsync } from './sha256.ts';

export type Draft = {
  rootId: string;
  path: string;
  text: string;
  /** The note's hash when the text was typed on top of it (see `base_hash` of a save). */
  baseHash?: string;
  /** Milliseconds since the epoch. */
  savedAt: number;
  /** SHA-256 hex of `text` (set by the journal; IndexedDB matches deletes against it). */
  textHash?: string;
};

export type DraftMeta = Omit<Draft, 'text' | 'textHash'>;

export interface DraftStore {
  put(d: Draft): Promise<void>;
  get(rootId: string, path: string): Promise<Draft | null>;
  /** Deletes the draft only when the SHA-256 of its text is one of `textHashes`. */
  remove(rootId: string, path: string, textHashes: string[]): Promise<void>;
  /** Drafts of one notes folder, without needing their text. */
  list(rootId: string): Promise<DraftMeta[]>;
}

export const DRAFT_INTERVAL_MS = 2000;
export const MAX_DRAFTS = 200;
/** Hashes of own writes remembered per note (the store holds the newest one anyway). */
const MAX_OWN_HASHES = 20;
/**
 * The timer's write of unchanged text is skipped only this long after this window's last
 * write: another window may have replaced the draft meanwhile, so it is written again then.
 */
export const DRAFT_REFRESH_MS = 10_000;

export function draftKey(rootId: string, path: string): string {
  return `${rootId}\n${path}`;
}

type Input = Omit<Draft, 'savedAt' | 'textHash'>;

/**
 * Writes and deletes drafts in order (a delete never overtakes an earlier write). Each store
 * fails on its own: the server being gone never stops the IndexedDB copy, and the other way
 * round.
 */
export class DraftJournal {
  private chain: Promise<void> = Promise.resolve();
  /** Per store: key -> what this window last wrote there and when (only skips the timer's writes). */
  private last: Map<string, { mark: string; at: number }>[];
  /** key -> hashes of texts this window wrote or sent (its own copies, safe to delete). */
  private own = new Map<string, string[]>();
  private stores: DraftStore[];
  private now: () => number;
  /** Best-effort copy to the server (store 1 and up) while the page is being hidden or closed. */
  private beacon?: (d: Draft) => boolean;

  constructor(stores: DraftStore[], now: () => number = () => Date.now(), beacon?: (d: Draft) => boolean) {
    this.stores = stores;
    this.now = now;
    this.beacon = beacon;
    this.last = stores.map(() => new Map());
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const next = this.chain.then(job, job);
    this.chain = next.catch(() => {});
    return this.chain;
  }

  private remember(key: string, hash: string): void {
    const list = (this.own.get(key) ?? []).filter((h) => h !== hash);
    list.push(hash);
    this.own.set(key, list.slice(-MAX_OWN_HASHES));
  }

  /** Waits until every write and delete asked for so far is done. */
  idle(): Promise<void> {
    return this.chain;
  }

  /**
   * Keeps `d`. `force` (after a failed save): always written, even if this window wrote the
   * same text before (another window may have deleted it since). Without `force` (the 2 s
   * timer) a store that got this text on this base less than DRAFT_REFRESH_MS ago is skipped.
   */
  write(d: Input, opts: { force?: boolean } = {}): Promise<void> {
    const savedAt = this.now();
    const key = draftKey(d.rootId, d.path);
    return this.enqueue(async () => {
      const textHash = await sha256HexAsync(d.text);
      const draft: Draft = { ...d, savedAt, textHash };
      const mark = `${textHash}|${d.baseHash ?? ''}`;
      this.remember(key, textHash);
      await Promise.all(
        this.stores.map(async (store, i) => {
          const prev = this.last[i].get(key);
          if (!opts.force && prev && prev.mark === mark && savedAt - prev.at < DRAFT_REFRESH_MS) return;
          try {
            await store.put(draft);
            this.last[i].set(key, { mark, at: savedAt });
          } catch {
            this.last[i].delete(key); // that store is unavailable now; the next write tries again
          }
        })
      );
    });
  }

  /**
   * Deletes the note's draft where its text is one of `texts` or one this window wrote.
   * Anything else (another window's newer typing) stays.
   */
  remove(rootId: string, path: string, texts: string[]): Promise<void> {
    return this.enqueue(() => this.removeNow(rootId, path, texts));
  }

  /** The delete itself (runs inside a queued job). */
  private async removeNow(rootId: string, path: string, texts: string[]): Promise<void> {
    const key = draftKey(rootId, path);
    const named = await Promise.all(texts.map((t) => sha256HexAsync(t)));
    const accept = [...new Set([...named, ...(this.own.get(key) ?? [])])];
    this.own.delete(key);
    await Promise.all(
      this.stores.map(async (store, i) => {
        this.last[i].delete(key);
        try {
          await store.remove(rootId, path, accept);
        } catch {
          // a stale copy is harmless: recovery drops a draft equal to the note on disk
        }
      })
    );
  }

  /** Whether this window wrote a draft for the note (since its last delete). */
  wrote(rootId: string, path: string): boolean {
    return this.own.has(draftKey(rootId, path));
  }

  /**
   * After a successful save of `savedText`: the draft is done when the editor shows exactly
   * that (deleted only if this window wrote one: nothing to do otherwise); newer typing is
   * kept again on the new base, so a later recovery is not taken for a conflict.
   */
  afterSave(current: Input, savedText: string): Promise<void> {
    if (current.text === savedText) {
      // Decided in the queue: a timer write still waiting there counts as written.
      return this.enqueue(async () => {
        if (this.wrote(current.rootId, current.path)) await this.removeNow(current.rootId, current.path, [savedText]);
      });
    }
    return this.write(current);
  }

  /** A rename or move: the note's draft follows it to the new path. */
  rename(rootId: string, oldPath: string, newPath: string): Promise<void> {
    const oldKey = draftKey(rootId, oldPath);
    const newKey = draftKey(rootId, newPath);
    return this.enqueue(async () => {
      const own = this.own.get(oldKey);
      if (own) {
        this.own.set(newKey, own);
        this.own.delete(oldKey);
      }
      await Promise.all(
        this.stores.map(async (store, i) => {
          this.last[i].delete(oldKey);
          this.last[i].delete(newKey);
          try {
            const d = await store.get(rootId, oldPath);
            if (!d) return;
            const textHash = d.textHash ?? (await sha256HexAsync(d.text));
            await store.put({ ...d, path: newPath, textHash });
            await store.remove(rootId, oldPath, [textHash]);
          } catch {
            // left where it was: recovery still offers it
          }
        })
      );
    });
  }

  /**
   * The page is being hidden or closed: no time to wait. Always writes (never skipped by
   * what was written before): IndexedDB at once, the server copy by beacon.
   */
  flushNow(d: Input): void {
    const textHash = sha256Hex(d.text);
    const draft: Draft = { ...d, savedAt: this.now(), textHash };
    const key = draftKey(d.rootId, d.path);
    this.remember(key, textHash);
    this.stores.forEach((store, i) => {
      this.last[i].delete(key);
      if (i > 0 && this.beacon) {
        this.beacon(draft);
        return;
      }
      store.put(draft).catch(() => {});
    });
  }
}

/** A draft that differs from its note: `disk` is null when the note no longer exists. */
export type Recoverable = {
  /** The newest copy. */
  draft: Draft;
  /** The texts of every copy of this note's draft (all are dealt with together). */
  texts: string[];
  disk: { text: string; hash: string } | null;
  /** The note changed on disk since the draft was typed on top of it. */
  changed: boolean;
};

/**
 * Drafts of the notes folder `rootId` whose newest text differs from the note on disk
 * (newest first). Drafts equal to the note are deleted (through `remove`, the journal's
 * conditional delete). `readNote` answers null when the note is gone and throws when it
 * can't tell (that draft is kept for later). `onlyPath` checks one note; `skip` leaves out
 * drafts the user put off ("Later").
 */
export async function findRecoverable(deps: {
  rootId: string;
  stores: DraftStore[];
  readNote: (path: string) => Promise<{ text: string; hash: string } | null>;
  remove: (rootId: string, path: string, texts: string[]) => Promise<void>;
  onlyPath?: string;
  skip?: (key: string) => boolean;
}): Promise<Recoverable[]> {
  const byKey = new Map<string, { meta: DraftMeta; stores: number[] }>();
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
      if (deps.skip?.(key)) continue;
      const seen = byKey.get(key);
      if (!seen) byKey.set(key, { meta, stores: [i] });
      else {
        seen.stores.push(i);
        if (meta.savedAt > seen.meta.savedAt) seen.meta = meta;
      }
    }
  }
  const out: Recoverable[] = [];
  const order = [...byKey.values()].sort((a, b) => b.meta.savedAt - a.meta.savedAt);
  for (const { meta, stores } of order) {
    const copies: Draft[] = [];
    for (const i of stores) {
      const d = await deps.stores[i].get(meta.rootId, meta.path).catch(() => null);
      if (d) copies.push(d);
    }
    if (copies.length === 0) continue;
    copies.sort((a, b) => b.savedAt - a.savedAt);
    const draft = copies[0];
    const texts = [...new Set(copies.map((c) => c.text))];
    let disk: { text: string; hash: string } | null;
    try {
      disk = await deps.readNote(meta.path);
    } catch {
      continue; // can't tell now (server busy, folder missing): keep it for later
    }
    if (disk && disk.text === draft.text) {
      await deps.remove(meta.rootId, meta.path, texts).catch(() => {});
      continue;
    }
    out.push({ draft, texts, disk, changed: disk !== null && (!draft.baseHash || draft.baseHash !== disk.hash) });
  }
  return out;
}

/**
 * One recovery scan of the notes folder in use. `listServer` (one call) tells which folder
 * that is now (it changes when the user picks another notes folder) and lists the server's
 * drafts; when the server can't be reached, `fallbackRootId` (the open note's folder) and
 * the IndexedDB copy are used.
 */
export async function scanDrafts(deps: {
  listServer: () => Promise<{ rootId: string; drafts: DraftMeta[] }>;
  fallbackRootId?: string;
  idb: DraftStore;
  server: DraftStore;
  readNote: (path: string) => Promise<{ text: string; hash: string } | null>;
  remove: (rootId: string, path: string, texts: string[]) => Promise<void>;
  skip?: (key: string) => boolean;
}): Promise<Recoverable[]> {
  let rootId = deps.fallbackRootId;
  let server: DraftStore = { ...deps.server, list: async () => [] };
  try {
    const listed = await deps.listServer();
    rootId = listed.rootId;
    server = { ...deps.server, list: async (r) => (r === listed.rootId ? listed.drafts : []) };
  } catch {
    // the server copy can't be listed now; IndexedDB may still have some
  }
  if (!rootId) return [];
  return findRecoverable({ rootId, stores: [deps.idb, server], readNote: deps.readNote, remove: deps.remove, skip: deps.skip });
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
