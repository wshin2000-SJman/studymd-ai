import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  UiStateSync,
  META_KEY,
  BACKUP_PREFIX,
  MAX_BACKUPS,
  fingerprint,
  mergeChatHistories,
  type UiEntry,
  type UiStateApi,
} from '../src/utils/uiState.ts';

class MemStorage {
  map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

/** The server's rules (`uistate.rs::merge`): last write wins, an equal time takes the new one. */
class FakeServer implements UiStateApi {
  entries: Record<string, UiEntry> = {};
  puts: Record<string, UiEntry>[] = [];
  down = false;
  /** Refuse batches with a value at least this long (413), like a full store. */
  full = Infinity;
  async get() {
    if (this.down) throw new TypeError('Failed to fetch');
    return structuredClone(this.entries);
  }
  async put(batch: Record<string, UiEntry>) {
    if (this.down) throw new TypeError('Failed to fetch');
    this.puts.push(structuredClone(batch));
    if (Object.values(batch).some((e) => (e.value?.length ?? 0) >= this.full)) {
      throw Object.assign(new Error('too big'), { status: 413 });
    }
    const newer: Record<string, UiEntry> = {};
    for (const [k, e] of Object.entries(batch)) {
      const saved = this.entries[k];
      if (saved && saved.at > e.at) newer[k] = saved;
      else this.entries[k] = { ...e };
    }
    return newer;
  }
}

const CHAT = 'studymd_chat_history:a.md';

test('old data at one port moves to the server, and another port gets it before the app starts', async () => {
  const server = new FakeServer();
  let clock = 1000;
  const port8000 = new MemStorage();
  port8000.setItem('studymd_theme', 'everforest');
  port8000.setItem(CHAT, '{"savedAt":1,"messages":[]}');
  port8000.setItem('mtl_session_token', 'not mirrored');
  const a = new UiStateSync(port8000, server, () => clock);
  assert.deepEqual(await a.pull(), []);
  await a.push();
  assert.deepEqual(Object.keys(server.entries).sort(), [CHAT, 'studymd_theme']);

  const port8001 = new MemStorage();
  const b = new UiStateSync(port8001, server, () => clock);
  assert.deepEqual((await b.pull()).sort(), [CHAT, 'studymd_theme']);
  assert.equal(port8001.getItem('studymd_theme'), 'everforest');
  assert.equal(port8001.getItem('mtl_session_token'), null);
  await b.push();
  assert.equal(server.puts.length, 1, 'nothing new to send from 8001');

  // A change at 8001 reaches 8000 at its next start; so does a delete.
  clock = 2000;
  port8001.setItem('studymd_theme', 'default-dark');
  port8001.removeItem(CHAT);
  await b.push();
  const a2 = new UiStateSync(port8000, server, () => clock);
  assert.deepEqual((await a2.pull()).sort(), [CHAT, 'studymd_theme']);
  assert.equal(port8000.getItem('studymd_theme'), 'default-dark');
  assert.equal(port8000.getItem(CHAT), null);
});

test('the first time at an address the server copy wins over stale local data', async () => {
  const server = new FakeServer();
  server.entries.studymd_theme = { value: 'new', at: 50 };
  const stale = new MemStorage();
  stale.setItem('studymd_theme', 'old');
  const s = new UiStateSync(stale, server, () => 60);
  await s.pull();
  assert.equal(stale.getItem('studymd_theme'), 'new');
  await s.push();
  assert.equal(server.puts.length, 0);
});

test('a change made here is not overwritten by the pull and is sent next', async () => {
  const server = new FakeServer();
  const st = new MemStorage();
  let clock = 10;
  const s = new UiStateSync(st, server, () => clock);
  st.setItem('studymd_web_search', '0');
  await s.pull();
  await s.push();
  // Another port changes it, but this page changed it too since the last exchange.
  server.entries.studymd_web_search = { value: '1', at: 20 };
  st.setItem('studymd_web_search', 'mine');
  clock = 30;
  const again = new UiStateSync(st, server, () => clock);
  assert.deepEqual(await again.pull(), []);
  assert.equal(st.getItem('studymd_web_search'), 'mine');
  await again.push();
  assert.deepEqual(server.entries.studymd_web_search, { value: 'mine', at: 30 });
});

test('a failed exchange loses nothing: the change is sent the next time', async () => {
  const server = new FakeServer();
  const st = new MemStorage();
  const s = new UiStateSync(st, server, () => 5);
  await s.pull();
  st.setItem('studymd_links_feature', '1');
  server.down = true;
  await assert.rejects(s.push());
  server.down = false;
  await s.push();
  assert.equal(server.entries.studymd_links_feature?.value, '1');
  assert.ok(JSON.parse(st.getItem(META_KEY)!).fp.studymd_links_feature === fingerprint('1'));
});

test('a newer value on the server comes back when sending an older one', async () => {
  const server = new FakeServer();
  const st = new MemStorage();
  const s = new UiStateSync(st, server, () => 5);
  await s.pull();
  server.entries.studymd_language = { value: 'en', at: 99 };
  st.setItem('studymd_language', 'ko');
  await s.push();
  assert.equal(st.getItem('studymd_language'), 'en');
});

test('big histories are sent in several requests', async () => {
  const server = new FakeServer();
  const st = new MemStorage();
  const s = new UiStateSync(st, server, () => 5);
  await s.pull();
  for (let i = 0; i < 4; i += 1) st.setItem(`studymd_chat_history:${i}.md`, 'x'.repeat(400_000));
  st.setItem('studymd_chat_history:huge.md', 'x'.repeat(1_200_000));
  await s.push();
  assert.ok(server.puts.length >= 2, `${server.puts.length} requests`);
  assert.equal(Object.keys(server.entries).length, 4, 'a value over the limit is left out');
  assert.ok(st.getItem('studymd_chat_history:huge.md'), 'and kept here');
});

const msg = (id: string, minute: number, content = id) => ({
  id,
  role: 'user',
  content,
  timestamp: new Date(Date.UTC(2026, 11, 24, 10, minute)).toISOString(),
});
const chat = (savedAt: number, ...messages: unknown[]) => JSON.stringify({ savedAt, messages });
const ids = (raw: string | null) => (JSON.parse(raw!).messages as { id: string }[]).map((m) => m.id);
const backups = (st: MemStorage) => [...st.map.keys()].filter((k) => k.startsWith(BACKUP_PREFIX));

test('upgrade: chatting on 8001 first does not wipe the longer history 8000 still has', async () => {
  const server = new FakeServer();
  // v1.0.6 ran at 8000 and kept a long chat about a.md there.
  const port8000 = new MemStorage();
  port8000.setItem(CHAT, chat(5, msg('m1', 1), msg('m2', 2), msg('m3', 3)));
  port8000.setItem('studymd_theme', 'everforest');
  // The new version started at 8001 (8000 still busy), showed an empty chat, and the user asked.
  const port8001 = new MemStorage();
  const b = new UiStateSync(port8001, server, () => 100);
  await b.pull();
  port8001.setItem(CHAT, chat(9, msg('n1', 30), msg('n2', 31)));
  port8001.setItem('studymd_theme', 'default');
  await b.push();

  // Next start is at the home port 8000: its first exchange.
  const a = new UiStateSync(port8000, server, () => 200);
  await a.pull();
  assert.deepEqual(ids(port8000.getItem(CHAT)), ['m1', 'm2', 'm3', 'n1', 'n2']);
  assert.equal(JSON.parse(port8000.getItem(CHAT)!).savedAt, 9);
  assert.equal(port8000.getItem('studymd_theme'), 'everforest', 'the longer value stays');
  await a.push();
  assert.deepEqual(ids(server.entries[CHAT].value), ['m1', 'm2', 'm3', 'n1', 'n2'], 'the merged chat goes up');
  assert.equal(server.entries.studymd_theme.value, 'everforest');
  // Both replaced values were kept here first.
  const kept = backups(port8000).map((k) => port8000.getItem(k));
  assert.ok(kept.includes(chat(5, msg('m1', 1), msg('m2', 2), msg('m3', 3))), 'old local chat');
  assert.ok(kept.includes('default'), 'the server value that was replaced');

  // 8001 later takes the merged chat as an ordinary newer value.
  const b2 = new UiStateSync(port8001, server, () => 300);
  await b2.pull();
  assert.deepEqual(ids(port8001.getItem(CHAT)), ['m1', 'm2', 'm3', 'n1', 'n2']);
});

test('merging chats keeps each message once, in time order', () => {
  const merged = mergeChatHistories(
    JSON.stringify([msg('a', 1), msg('c', 3)]),
    chat(2, msg('b', 2), msg('c', 3), { id: 'x', role: 'user', content: 'no time' })
  );
  assert.deepEqual(ids(merged), ['a', 'b', 'c', 'x']);
  assert.equal(mergeChatHistories('not json', chat(1)), null);
});

test('backups are capped, oldest dropped first', async () => {
  const server = new FakeServer();
  const st = new MemStorage();
  let clock = 1;
  const s = new UiStateSync(st, server, () => clock);
  await s.pull();
  for (let i = 0; i < MAX_BACKUPS + 5; i += 1) {
    st.setItem('studymd_language', `here-${i}`);
    clock += 1;
    await s.push();
    server.entries.studymd_language = { value: `there-${i}`, at: clock + 1000 };
    await new UiStateSync(st, server, () => clock).pull();
  }
  const keys = backups(st);
  assert.equal(keys.length, MAX_BACKUPS);
  assert.ok(!keys.some((k) => st.getItem(k) === 'here-0'), 'the oldest went first');
});

test('a full store on the server: settings still go up, big values wait instead of retrying', async () => {
  const server = new FakeServer();
  server.full = 100_000;
  const st = new MemStorage();
  let clock = 1;
  const s = new UiStateSync(st, server, () => clock);
  await s.pull();
  st.setItem('studymd_chat_history:big.md', 'x'.repeat(200_000));
  st.setItem('studymd_theme', 'dark');
  await s.push();
  assert.equal(server.entries.studymd_theme?.value, 'dark');
  const tries = server.puts.length;
  clock += 5_000;
  await s.push();
  assert.equal(server.puts.length, tries, 'no new try for a while');
});

test('first exchange with a full store here: neither copy overwrites the other', async () => {
  const server = new FakeServer();
  server.entries[CHAT] = { value: chat(9, msg('n1', 30)), at: 50 };
  class FullStorage extends MemStorage {
    setItem(k: string, v: string) {
      if (k === CHAT) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
      super.setItem(k, v);
    }
  }
  const st = new FullStorage();
  st.map.set(CHAT, chat(5, msg('m1', 1), msg('m2', 2)));
  const s = new UiStateSync(st, server, () => 100);
  await s.pull();
  await s.push();
  assert.deepEqual(ids(server.entries[CHAT].value), ['n1'], 'the server copy stays');
  assert.deepEqual(ids(st.getItem(CHAT)), ['m1', 'm2'], 'and so does this one');
});
