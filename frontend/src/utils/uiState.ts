/**
 * Chat history and UI preferences survive a port change (S-M4).
 *
 * The page keeps them in localStorage under `studymd_*` keys. localStorage belongs to one
 * address (`127.0.0.1:<port>`), so a start on another port used to show an empty chat and the
 * default theme. This mirrors those keys on the server (`/api/ui-state`, rust `uistate.rs`):
 *
 * - `pull()` runs before the app is drawn: the server's copy comes into this port's storage.
 *   The first time at an address (no `mtl_ui_state_meta` yet) neither side simply wins: chat
 *   histories are merged message by message (an upgrade may have chatted on another port while
 *   this one still had the older history), other keys keep the longer value (or the newer
 *   `savedAt`); the result is sent up. Keys only this address has are sent up too (that is the
 *   move of old data from before this version).
 * - Before a value here is replaced, it is kept under `backup:<time>:<n>:<key>` (this address only,
 *   at most `MAX_BACKUPS` and `MAX_BACKUP_CHARS`, oldest dropped first).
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
/** Values up to this size go first, in their own request (settings never wait behind chats). */
const SMALL_CHARS = 10_000;
/** After the server says "too big" (413), big values wait this long before trying again. */
export const TOO_BIG_WAIT_MS = 10 * 60_000;

/** Replaced values are kept here, at this address only (no `studymd_` prefix: not mirrored). */
export const BACKUP_PREFIX = 'backup:';
export const MAX_BACKUPS = 20;
export const MAX_BACKUP_CHARS = 500_000;
const CHAT_PREFIX = 'studymd_chat_history:';
/** Tells apart backups made in the same millisecond. */
let backupSeq = 0;

interface ChatEntry {
  savedAt: number;
  messages: unknown[];
}

function parseChat(raw: string): ChatEntry | null {
  try {
    const v = JSON.parse(raw) as unknown;
    if (Array.isArray(v)) return { savedAt: 0, messages: v };
    if (v && typeof v === 'object' && Array.isArray((v as ChatEntry).messages)) {
      const savedAt = (v as ChatEntry).savedAt;
      return { savedAt: typeof savedAt === 'number' ? savedAt : 0, messages: (v as ChatEntry).messages };
    }
  } catch {
    // not a chat history
  }
  return null;
}

function messageId(m: unknown): string | null {
  const id = m && typeof m === 'object' ? (m as { id?: unknown }).id : undefined;
  return typeof id === 'string' ? id : null;
}

/**
 * Both copies of one note's chat: every message once (by id), in time order. A message without a
 * readable time keeps its place after the one before it. Null when either isn't a chat history.
 */
export function mergeChatHistories(a: string, b: string): string | null {
  const pa = parseChat(a);
  const pb = parseChat(b);
  if (!pa || !pb) return null;
  const items: { m: unknown; t: number; i: number }[] = [];
  const ids = new Set<string>();
  let i = 0;
  for (const list of [pa.messages, pb.messages]) {
    let last = 0;
    for (const m of list) {
      const ts = m && typeof m === 'object' ? Date.parse(String((m as { timestamp?: unknown }).timestamp)) : NaN;
      if (Number.isFinite(ts)) last = ts;
      const id = messageId(m);
      if (id !== null) {
        if (ids.has(id)) continue;
        ids.add(id);
      }
      items.push({ m, t: last, i: i++ });
    }
  }
  items.sort((x, y) => x.t - y.t || x.i - y.i);
  return JSON.stringify({ savedAt: Math.max(pa.savedAt, pb.savedAt), messages: items.map((x) => x.m) });
}

function savedAtOf(raw: string): number | null {
  try {
    const v = JSON.parse(raw) as { savedAt?: unknown } | null;
    return v && typeof v === 'object' && typeof v.savedAt === 'number' ? v.savedAt : null;
  } catch {
    return null;
  }
}

/** The first exchange at an address, both sides have a different value: what to keep. */
export function firstTimeValue(key: string, local: string, server: string): string {
  if (key.startsWith(CHAT_PREFIX)) {
    const merged = mergeChatHistories(local, server);
    if (merged !== null) return merged;
  }
  const a = savedAtOf(local);
  const b = savedAtOf(server);
  if (a !== null && b !== null && a !== b) return a > b ? local : server;
  return local.length > server.length ? local : server;
}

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
  /** After a 413, big values wait until then. */
  private tooBigUntil = 0;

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

  /** Keeps a value that is about to be replaced (best effort, capped). */
  private backup(key: string, value: string): void {
    if (value.length > MAX_BACKUP_CHARS) return;
    try {
      const now = this.now();
      const all: { k: string; at: number; n: number; size: number }[] = [];
      for (let i = 0; i < this.storage.length; i += 1) {
        const k = this.storage.key(i);
        if (!k || !k.startsWith(BACKUP_PREFIX)) continue;
        // backup:<time>:<n>:<key>
        const [, at, n] = k.split(':');
        all.push({ k, at: Number(at) || 0, n: Number(n) || 0, size: this.storage.getItem(k)?.length ?? 0 });
      }
      all.sort((x, y) => x.at - y.at || x.n - y.n);
      let total = all.reduce((n, b) => n + b.size, 0) + value.length;
      while (all.length > 0 && (all.length + 1 > MAX_BACKUPS || total > MAX_BACKUP_CHARS)) {
        const old = all.shift()!;
        this.storage.removeItem(old.k);
        total -= old.size;
      }
      backupSeq += 1;
      this.storage.setItem(`${BACKUP_PREFIX}${now}:${backupSeq}:${key}`, value);
    } catch {
      // Storage full: the value is replaced without a copy, as before.
    }
  }

  /** Writes the server's value here. False when this storage refused it (full). */
  private apply(key: string, e: UiEntry, meta: Meta): boolean {
    const old = this.get(key);
    if (old !== null && old !== e.value) this.backup(key, old);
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
      if (firstTime && local !== null && entry.value !== null && local !== entry.value) {
        // Neither side simply wins (S-M4 upgrade: the other port may hold the newer chat).
        const kept = firstTimeValue(key, local, entry.value);
        if (kept !== local) {
          if (!this.apply(key, { value: kept, at: entry.at }, meta)) {
            // Storage full here: each side keeps its own copy; nothing is sent over the server's.
            meta.fp[key] = fingerprint(local);
            meta.at[key] = entry.at;
            continue;
          }
          changed.push(key);
        }
        if (kept !== entry.value) {
          // The server's value is replaced by the next push: keep it here first.
          this.backup(key, entry.value);
          meta.fp[key] = fingerprint(entry.value);
          meta.at[key] = entry.at;
          this.seen.delete(key);
        }
        continue;
      }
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
      const sizeOf = ([k, e]: [string, UiEntry]) => k.length + (e.value?.length ?? 0);
      const small = out.filter((x) => sizeOf(x) <= SMALL_CHARS);
      const big = out.filter((x) => sizeOf(x) > SMALL_CHARS);
      const sendAll = async (list: [string, UiEntry][]) => {
        for (const x of list) {
          const n = sizeOf(x);
          if (size > 0 && size + n > BATCH_CHARS) await send();
          batch[x[0]] = x[1];
          size += n;
        }
        await send();
      };
      // Settings first, on their own: a store that is full can't hold them back.
      await sendAll(small);
      if (big.length === 0 || now < this.tooBigUntil) return;
      try {
        await sendAll(big);
      } catch (err) {
        if ((err as { status?: unknown } | null)?.status !== 413) throw err;
        // The server is full: try the big values again later instead of every few seconds.
        this.tooBigUntil = now + TOO_BIG_WAIT_MS;
        batch = {};
        size = 0;
      }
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
