// Every localStorage read/write/remove/migrate for chat history lives here.
// Stored value: { savedAt, messages }. Older builds stored a bare array; those
// still load and count as the oldest entries when space has to be freed.
import type { ChatMessage } from '../types';

export const CHAT_EVICTED_TOAST = '대화 기록 저장 공간이 가득 차 오래된 대화를 정리했습니다.';
export const CHAT_FULL_TOAST = '대화 기록 저장 공간이 가득 찼습니다. 일부 대화가 저장되지 않았습니다.';

export const CHAT_STORAGE_PREFIX = 'studymd_chat_history:';
export const MAX_STORED_MESSAGES = 50;

/** The part of the Web Storage API we use (a plain object in tests). */
export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** ok: written (or removed); evicted: written after dropping older chats; full: not written; unavailable: no storage / private mode. */
export type ChatSaveResult = 'ok' | 'evicted' | 'full' | 'unavailable';

function defaultStorage(): StorageLike | null {
  try {
    return (globalThis as { localStorage?: StorageLike }).localStorage ?? null;
  } catch {
    return null;
  }
}

export function chatStorageKey(notePath: string | null): string {
  return `${CHAT_STORAGE_PREFIX}${notePath || '__default__'}`;
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014
  );
}

function parseEntry(raw: string | null): { savedAt: number; messages: unknown[] } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return { savedAt: 0, messages: parsed };
    if (parsed && Array.isArray(parsed.messages)) {
      const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : 0;
      return { savedAt, messages: parsed.messages };
    }
  } catch {
    // unreadable entry
  }
  return null;
}

function savedAtOf(raw: string | null): number {
  return parseEntry(raw)?.savedAt ?? 0;
}

export function loadChatHistory(
  notePath: string | null,
  storage: StorageLike | null = defaultStorage()
): ChatMessage[] {
  if (!storage) return [];
  try {
    const entry = parseEntry(storage.getItem(chatStorageKey(notePath)));
    if (!entry) return [];
    return entry.messages
      .filter(
        (item): item is ChatMessage =>
          !!item &&
          typeof (item as ChatMessage).id === 'string' &&
          ((item as ChatMessage).role === 'user' || (item as ChatMessage).role === 'assistant') &&
          typeof (item as ChatMessage).content === 'string' &&
          ((item as ChatMessage).role === 'user' || (item as ChatMessage).content.trim() !== '')
      )
      .slice(-MAX_STORED_MESSAGES);
  } catch {
    return [];
  }
}

/** Other notes' history keys, oldest first (entries without savedAt first). */
function evictionOrder(storage: StorageLike, keepKey: string): string[] {
  const keys: { key: string; savedAt: number }[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k && k !== keepKey && k.startsWith(CHAT_STORAGE_PREFIX)) {
      keys.push({ key: k, savedAt: savedAtOf(storage.getItem(k)) });
    }
  }
  keys.sort((a, b) => a.savedAt - b.savedAt);
  return keys.map((k) => k.key);
}

export function saveChatHistory(
  notePath: string | null,
  messages: ChatMessage[],
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now()
): ChatSaveResult {
  if (!storage) return 'unavailable';
  const key = chatStorageKey(notePath);
  const keep = messages
    .filter((m) => m.role === 'user' || m.content.trim() !== '')
    .slice(-MAX_STORED_MESSAGES);
  try {
    if (keep.length === 0) {
      storage.removeItem(key);
      return 'ok';
    }
  } catch {
    return 'unavailable';
  }
  return writeOrEvict(storage, key, JSON.stringify({ savedAt: now, messages: keep }));
}

/**
 * Writes `value` under `key`. When storage is full, drops other notes' histories,
 * oldest first, until it fits. If it never fits, every dropped entry is put back,
 * so nobody's chat is lost for nothing.
 */
function writeOrEvict(storage: StorageLike, key: string, value: string): ChatSaveResult {
  try {
    storage.setItem(key, value);
    return 'ok';
  } catch (err) {
    if (!isQuotaError(err)) return 'unavailable';
  }
  let order: string[];
  try {
    order = evictionOrder(storage, key);
  } catch {
    return 'full';
  }
  const evicted: [string, string][] = [];
  for (const victim of order) {
    try {
      const old = storage.getItem(victim);
      storage.removeItem(victim);
      if (old !== null) evicted.push([victim, old]);
      storage.setItem(key, value);
      return 'evicted';
    } catch (err) {
      if (!isQuotaError(err)) break;
    }
  }
  for (const [k, v] of evicted.reverse()) {
    try {
      storage.setItem(k, v);
    } catch {
      // ignore: best effort
    }
  }
  return 'full';
}

let fullToastShown = false;

/** Turns a save result into at most one toast (the "full" one once per session). */
export function reportChatSave(result: ChatSaveResult, toast: (msg: string) => void): void {
  if (result === 'evicted') {
    toast(CHAT_EVICTED_TOAST);
  } else if (result === 'full' && !fullToastShown) {
    fullToastShown = true;
    toast(CHAT_FULL_TOAST);
  }
}

/** Test hook. */
export function resetChatToastState(): void {
  fullToastShown = false;
}

export function migrateChatHistory(
  oldNotePath: string,
  newNotePath: string,
  storage: StorageLike | null = defaultStorage()
): ChatSaveResult {
  if (!storage || !oldNotePath || !newNotePath || oldNotePath === newNotePath) return 'ok';
  try {
    const oldKey = chatStorageKey(oldNotePath);
    const existing = storage.getItem(oldKey);
    if (existing === null) return 'ok';
    // Remove first so a full storage has room for the same bytes under the new key.
    storage.removeItem(oldKey);
    const result = writeOrEvict(storage, chatStorageKey(newNotePath), existing);
    if (result === 'ok' || result === 'evicted') return result;
    try {
      storage.setItem(oldKey, existing);
    } catch {
      // ignore: nothing more we can do
    }
    return result;
  } catch {
    return 'unavailable';
  }
}

export function removeChatHistory(
  notePath: string,
  storage: StorageLike | null = defaultStorage()
): void {
  if (!storage || !notePath) return;
  try {
    storage.removeItem(chatStorageKey(notePath));
  } catch {
    // ignore
  }
}

export function removeFolderChatHistory(
  folderPath: string,
  storage: StorageLike | null = defaultStorage()
): void {
  if (!storage || !folderPath) return;
  try {
    const exact = chatStorageKey(folderPath);
    const prefix = `${exact}/`;
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && (k === exact || k.startsWith(prefix))) toRemove.push(k);
    }
    toRemove.forEach((k) => storage.removeItem(k));
  } catch {
    // ignore
  }
}

/** A chat list together with the note (path + open session) it belongs to. */
export interface OwnedChat {
  path: string | null;
  session: number;
  messages: ChatMessage[];
}

/**
 * What the idle autosave may write: the list only under its own note, and only
 * while that note is the open one. Right after a note switch the old list is
 * still on screen for one commit; it must never be written under the new path.
 */
export function chatToPersist(
  chat: OwnedChat,
  openPath: string | null,
  openSession: number,
  streaming: boolean
): { path: string | null; messages: ChatMessage[] } | null {
  if (streaming) return null;
  if (chat.session !== openSession || chat.path !== openPath) return null;
  return { path: chat.path, messages: chat.messages };
}
