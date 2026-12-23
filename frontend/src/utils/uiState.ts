/**
 * Chat history and UI preferences survive a port change (S-M4).
 *
 * The page keeps them in localStorage under `studymd_*` keys. localStorage belongs to one
 * address (`127.0.0.1:<port>`), so a start on another port used to show an empty chat and the
 * default theme. This mirrors those keys on the server (`/api/ui-state`, rust `uistate.rs`):
 *
 * - `pull()` runs before the app is drawn: the server's copy comes into this port's storage.
 *   The first time at an address (no `mtl_ui_state_meta` yet) the server's copy wins; keys only
 *   this address has are sent up (that is the move of old data from before this version).
 * - `push()` sends keys that changed here since the last exchange (every few seconds and when
 *   the window is hidden). Last write wins per key; a deleted key is sent as `null`.
 *
 * Nothing here ever deletes a key the user didn't delete: a failed exchange just tries again.
 */

export const SYNC_PREFIX = 'studymd_';
/** What was last exchanged with the server (not itself mirrored: no `studymd_` prefix). */
export const META_KEY = 'mtl_ui_state_meta';
/** Larger values are left out (the server refuses them). */
export const MAX_VALUE_CHARS = 1_000_000;
/** One request carries at most about this much text. */
const BATCH_CHARS = 900_000;

export interface UiEntry {
  value: string | null;
  at: number;
}

export interface UiStateApi {
  get(): Promise<Record<string, UiEntry>>;
  /** Sends entries; answers the saved ones that were newer. `keepalive` when the window is closing. */
  put(entries: Record<string, UiEntry>, keepalive: boolean): Promise<Record<string, UiEntry>>;
}

export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface Meta {
  /** Fingerprint of the value last exchanged, per key. */
  fp: Record<string, string>;
  /** Time (`at`) of the value last exchanged, per key. */
  at: Record<string, number>;
}

/** Length plus FNV-1a over the UTF-16 units: cheap, and enough to notice a change. */
export function fingerprint(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${value.length}:${h.toString(36)}`;
}

export class UiStateSync {
  private readonly storage: StorageLike;
  private readonly api: UiStateApi;
  private readonly now: () => number;
  /** Values seen at the last check in this page, so unchanged keys skip the fingerprint. */
  private readonly seen = new Map<string, string>();
  private chain: Promise<void> = Promise.resolve();

  constructor(storage: StorageLike, api: UiStateApi, now: () => number = Date.now) {
    this.storage = storage;
    this.api = api;
    this.now = now;
  }

  private loadMeta(): Meta | null {
    try {
      const raw = this.storage.getItem(META_KEY);
      if (!raw) return null;
      const m = JSON.parse(raw) as Partial<Meta>;
      return { fp: m.fp && typeof m.fp === 'object' ? m.fp : {}, at: m.at && typeof m.at === 'object' ? m.at : {} };
    } catch {
      return null;
    }
  }

  private saveMeta(meta: Meta): void {
    try {
      this.storage.setItem(META_KEY, JSON.stringify(meta));
    } catch {
      // Storage full: the next exchange sends a little more again; nothing is lost.
    }
  }

  private localKeys(): string[] {
    const keys: string[] = [];
    try {
      for (let i = 0; i < this.storage.length; i += 1) {
        const k = this.storage.key(i);
        if (k && k.startsWith(SYNC_PREFIX)) keys.push(k);
      }
    } catch {
      // no storage
    }
    return keys;
  }

  private get(key: string): string | null {
    try {
      return this.storage.getItem(key);
    } catch {
      return null;
    }
  }

  /** Writes the server's value here. False when this storage refused it (full). */
  private apply(key: string, e: UiEntry, meta: Meta): boolean {
    try {
      if (e.value === null) this.storage.removeItem(key);
      else this.storage.setItem(key, e.value);
    } catch {
      return false;
    }
    if (e.value === null) delete meta.fp[key];
    else meta.fp[key] = fingerprint(e.value);
    meta.at[key] = e.at;
    if (e.value === null) this.seen.delete(key);
    else this.seen.set(key, e.value);
    return true;
  }

  /** The server's copy into this address's storage. Answers the keys whose value changed here. */
  async pull(): Promise<string[]> {
    const server = await this.api.get();
    const stored = this.loadMeta();
    const firstTime = stored === null;
    const meta: Meta = stored ?? { fp: {}, at: {} };
    const changed: string[] = [];
    for (const [key, entry] of Object.entries(server)) {
      if (!key.startsWith(SYNC_PREFIX) || !entry || typeof entry.at !== 'number') continue;
      const local = this.get(key);
      const localFp = local === null ? undefined : fingerprint(local);
      // Changed here since the last exchange: that change is newer and is sent by `push`.
      const changedHere = !firstTime && localFp !== meta.fp[key];
      if (changedHere) continue;
      if (!firstTime && entry.at <= (meta.at[key] ?? -Infinity)) continue;
      if (local === entry.value) {
        if (entry.value !== null) meta.fp[key] = localFp!;
        meta.at[key] = entry.at;
        continue;
      }
      if (this.apply(key, entry, meta)) changed.push(key);
    }
    this.saveMeta(meta);
    return changed;
  }

  /** Sends what changed here since the last exchange. */
  push(keepalive = false): Promise<void> {
    // One exchange at a time; a call while one runs waits for it and then runs.
    const run = async () => {
      const meta = this.loadMeta() ?? { fp: {}, at: {} };
      const out: [string, UiEntry][] = [];
      const now = this.now();
      const present = new Set<string>();
      for (const key of this.localKeys()) {
        present.add(key);
        const value = this.get(key);
        if (value === null) continue;
        // `seen` holds values known to match what the server has: no fingerprint needed.
        if (this.seen.get(key) === value) continue;
        if (value.length > MAX_VALUE_CHARS) continue;
        if (meta.fp[key] === fingerprint(value)) {
          this.seen.set(key, value);
          continue;
        }
        out.push([key, { value, at: now }]);
      }
      for (const key of Object.keys(meta.fp)) {
        if (!present.has(key)) out.push([key, { value: null, at: now }]);
      }
      let batch: Record<string, UiEntry> = {};
      let size = 0;
      const send = async () => {
        const keys = Object.keys(batch);
        if (keys.length === 0) return;
        const small = size < 60_000;
        const newer = await this.api.put(batch, keepalive && small);
        for (const k of keys) {
          const e = batch[k];
          if (e.value === null) delete meta.fp[k];
          else meta.fp[k] = fingerprint(e.value);
          meta.at[k] = e.at;
          if (e.value === null) this.seen.delete(k);
          else this.seen.set(k, e.value);
        }
        for (const [k, e] of Object.entries(newer ?? {})) {
          if (k.startsWith(SYNC_PREFIX) && e && typeof e.at === 'number') this.apply(k, e, meta);
        }
        this.saveMeta(meta);
        batch = {};
        size = 0;
      };
      for (const [k, e] of out) {
        const n = k.length + (e.value?.length ?? 0);
        if (size > 0 && size + n > BATCH_CHARS) await send();
        batch[k] = e;
        size += n;
      }
      await send();
    };
    const next = this.chain.then(run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

/** Keys whose change needs the page to re-read a setting already in use. */
export const LANGUAGE_KEY = 'studymd_language';

/** How often changes here are sent (also when the window is hidden). */
export const PUSH_EVERY_MS = 5_000;

/**
 * Before the app is drawn: pulls the server's copy (waits at most `waitMs`; a late answer is
 * still applied through `onChanged`), then keeps sending changes.
 */
export async function startUiStateSync(
  sync: UiStateSync,
  onChanged: (keys: string[]) => void,
  waitMs = 3_000
): Promise<void> {
  const pulled = sync.pull().catch(() => [] as string[]);
  const first = await Promise.race([
    pulled,
    new Promise<null>((r) => setTimeout(() => r(null), waitMs)),
  ]);
  if (first === null) {
    void pulled.then((keys) => {
      if (keys.length > 0) onChanged(keys);
    });
  } else if (first.length > 0) {
    onChanged(first);
  }
  const push = (keepalive: boolean) => void sync.push(keepalive).catch(() => undefined);
  // The first push waits for the pull, so a slow server can't make old local values look new.
  void pulled.then(() => {
    push(false);
    setInterval(() => push(false), PUSH_EVERY_MS);
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') push(true);
    });
  }
}
