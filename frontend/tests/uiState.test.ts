import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UiStateSync, META_KEY, fingerprint, type UiEntry, type UiStateApi } from '../src/utils/uiState.ts';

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
  async get() {
    if (this.down) throw new TypeError('Failed to fetch');
    return structuredClone(this.entries);
  }
  async put(batch: Record<string, UiEntry>) {
    if (this.down) throw new TypeError('Failed to fetch');
    this.puts.push(structuredClone(batch));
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
