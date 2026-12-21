import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAT_EVICTED_TOAST,
  CHAT_FULL_TOAST,
  chatStorageKey,
  loadChatHistory,
  migrateChatHistory,
  removeFolderChatHistory,
  reportChatSave,
  resetChatToastState,
  saveChatHistory,
  type StorageLike,
} from '../src/utils/chatStore.ts';
import type { ChatMessage } from '../src/types.ts';

/** Fake localStorage that throws QuotaExceededError once the total size passes `limit` chars. */
function fakeStorage(limit = Infinity): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  const size = () => [...map].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    map,
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem(k, v) {
      const before = map.get(k);
      map.set(k, v);
      if (size() > limit) {
        if (before === undefined) map.delete(k);
        else map.set(k, before);
        throw new DOMException('full', 'QuotaExceededError');
      }
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function msgs(text: string, n = 1): ChatMessage[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `u-${i}`,
    role: 'user' as const,
    content: text,
    timestamp: '',
  }));
}

test('save and load round trip with savedAt', () => {
  const s = fakeStorage();
  assert.equal(saveChatHistory('a.md', msgs('hi'), s, 123), 'ok');
  const raw = JSON.parse(s.getItem(chatStorageKey('a.md'))!);
  assert.equal(raw.savedAt, 123);
  assert.deepEqual(loadChatHistory('a.md', s), msgs('hi'));
});

test('old bare-array entries still load', () => {
  const s = fakeStorage();
  s.setItem(chatStorageKey('old.md'), JSON.stringify(msgs('legacy')));
  assert.deepEqual(loadChatHistory('old.md', s), msgs('legacy'));
});

test('empty history removes the key', () => {
  const s = fakeStorage();
  saveChatHistory('a.md', msgs('hi'), s);
  saveChatHistory('a.md', [], s);
  assert.equal(s.getItem(chatStorageKey('a.md')), null);
});

test('full storage evicts other notes oldest first and keeps the current note', () => {
  const s = fakeStorage(2100);
  const big = 'x'.repeat(300);
  // legacy entry (no savedAt) counts as oldest
  s.setItem(chatStorageKey('legacy.md'), JSON.stringify(msgs(big)));
  assert.equal(saveChatHistory('old.md', msgs(big), s, 1), 'ok');
  assert.equal(saveChatHistory('mid.md', msgs(big), s, 2), 'ok');
  assert.equal(saveChatHistory('new.md', msgs(big), s, 3), 'ok');
  assert.equal(saveChatHistory('cur.md', msgs(big), s, 4), 'ok');
  // Current note grows past the limit: needs room
  const result = saveChatHistory('cur.md', msgs(big, 3), s, 5);
  assert.equal(result, 'evicted');
  assert.equal(loadChatHistory('cur.md', s).length, 3);
  assert.equal(s.getItem(chatStorageKey('legacy.md')), null, 'legacy evicted first');
  assert.notEqual(s.getItem(chatStorageKey('new.md')), null, 'newest other note kept');
});

test('still too big after evicting everything else reports full', () => {
  const s = fakeStorage(500);
  saveChatHistory('other.md', msgs('y'.repeat(50)), s, 1);
  saveChatHistory('cur.md', msgs('small'), s, 2);
  const result = saveChatHistory('cur.md', msgs('z'.repeat(1000)), s, 3);
  assert.equal(result, 'full');
  assert.deepEqual(loadChatHistory('cur.md', s), msgs('small'), 'previous copy of current note kept');
});

test('full toast shows once per session, eviction toast each time', () => {
  resetChatToastState();
  const shown: string[] = [];
  const toast = (m: string) => shown.push(m);
  reportChatSave('full', toast);
  reportChatSave('full', toast);
  reportChatSave('evicted', toast);
  reportChatSave('ok', toast);
  assert.deepEqual(shown, [CHAT_FULL_TOAST, CHAT_EVICTED_TOAST]);
});

test('migrate and folder removal', () => {
  const s = fakeStorage();
  saveChatHistory('f/a.md', msgs('a'), s);
  migrateChatHistory('f/a.md', 'f/b.md', s);
  assert.equal(s.getItem(chatStorageKey('f/a.md')), null);
  assert.deepEqual(loadChatHistory('f/b.md', s), msgs('a'));
  saveChatHistory('fx.md', msgs('keep'), s);
  removeFolderChatHistory('f', s);
  assert.equal(s.getItem(chatStorageKey('f/b.md')), null);
  assert.notEqual(s.getItem(chatStorageKey('fx.md')), null);
});
