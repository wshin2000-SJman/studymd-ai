import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DraftJournal,
  draftKey,
  findRecoverable,
  recoveredNoteName,
  restoreIntoNote,
  saveAsNewNote,
  scanDrafts,
  type Draft,
  type DraftStore,
} from '../src/utils/drafts.ts';

const H = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

/** An in-memory store with conditional deletes; `down` makes every call fail (server gone). */
function memStore() {
  const map = new Map<string, Draft>();
  const calls: string[] = [];
  const s = {
    map,
    calls,
    down: false,
    async put(d: Draft) {
      calls.push(`put ${d.path} ${d.text}`);
      if (s.down) throw new Error('down');
      map.set(draftKey(d.rootId, d.path), { ...d });
    },
    async get(rootId: string, path: string) {
      if (s.down) throw new Error('down');
      return map.get(draftKey(rootId, path)) ?? null;
    },
    async remove(rootId: string, path: string, hashes: string[]) {
      calls.push(`remove ${path}`);
      if (s.down) throw new Error('down');
      const d = map.get(draftKey(rootId, path));
      if (d && hashes.includes(H(d.text))) map.delete(draftKey(rootId, path));
    },
    async list(rootId: string) {
      if (s.down) throw new Error('down');
      return [...map.values()].filter((d) => d.rootId === rootId).map(({ text: _t, textHash: _h, ...m }) => m);
    },
  };
  return s satisfies DraftStore & { map: Map<string, Draft> };
}

const R = 'root1';

test('the journal writes to every store, and a delete never overtakes an earlier write', async () => {
  const idb = memStore();
  const srv = memStore();
  const j = new DraftJournal([idb, srv], () => 100);
  void j.write({ rootId: R, path: 'n.md', text: 'typed', baseHash: 'h' });
  void j.remove(R, 'n.md', ['typed']);
  await j.idle();
  assert.deepEqual(idb.calls, ['put n.md typed', 'remove n.md']);
  assert.deepEqual(srv.calls, ['put n.md typed', 'remove n.md']);
  assert.equal(srv.map.size, 0);
});

test('one store failing never stops the other, and the failed one is tried again next time', async () => {
  const idb = memStore();
  const srv = memStore();
  srv.down = true;
  const j = new DraftJournal([idb, srv]);
  await j.write({ rootId: R, path: 'n.md', text: 'a' });
  assert.equal(idb.map.get(draftKey(R, 'n.md'))?.text, 'a');
  srv.down = false;
  await j.write({ rootId: R, path: 'n.md', text: 'a' });
  assert.equal(srv.map.get(draftKey(R, 'n.md'))?.text, 'a', 'same text, but the server never got it');
  // Same text again (the 2 s timer): not written a second time anywhere.
  await j.write({ rootId: R, path: 'n.md', text: 'a' });
  assert.equal(idb.calls.filter((c) => c.startsWith('put')).length, 1);
  assert.equal(srv.calls.filter((c) => c.startsWith('put')).length, 2);
  // The same text on a new base (a save of older text landed): written again (M-1).
  await j.write({ rootId: R, path: 'n.md', text: 'a', baseHash: 'h2' });
  assert.equal(idb.map.get(draftKey(R, 'n.md'))?.baseHash, 'h2');
});

// Fix round 1 (I-1): two windows on the same note share both stores.
test('two windows: a save in one never deletes the other window\'s different text', async () => {
  const idb = memStore();
  const srv = memStore();
  const a = new DraftJournal([idb, srv]);
  const b = new DraftJournal([idb, srv]);
  await a.write({ rootId: R, path: 'x.md', text: 'tab A typing' });
  // Tab B saved its own (different) text and drops its draft.
  await b.write({ rootId: R, path: 'x.md', text: 'tab B text' });
  await a.write({ rootId: R, path: 'x.md', text: 'tab A typing more' });
  await b.afterSave({ rootId: R, path: 'x.md', text: 'tab B text' }, 'tab B text');
  assert.equal(idb.map.get(draftKey(R, 'x.md'))?.text, 'tab A typing more');
  assert.equal(srv.map.get(draftKey(R, 'x.md'))?.text, 'tab A typing more');
});

test('two windows: after the other window deleted it, a failed save writes the same text again', async () => {
  const idb = memStore();
  const srv = memStore();
  const a = new DraftJournal([idb, srv]);
  const b = new DraftJournal([idb, srv]);
  await a.write({ rootId: R, path: 'x.md', text: 'TA' });
  // Tab B, on its recovery prompt, deals with that very text (e.g. Discard).
  await b.remove(R, 'x.md', ['TA']);
  assert.equal(srv.map.size, 0);
  await a.write({ rootId: R, path: 'x.md', text: 'TA' }, { force: true });
  assert.equal(idb.map.get(draftKey(R, 'x.md'))?.text, 'TA');
  assert.equal(srv.map.get(draftKey(R, 'x.md'))?.text, 'TA');
  // The page closing always writes too.
  await b.remove(R, 'x.md', ['TA']);
  a.flushNow({ rootId: R, path: 'x.md', text: 'TA' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(idb.map.get(draftKey(R, 'x.md'))?.text, 'TA');
});

test('after a save: the same text deletes the window\'s own older copies; newer typing is kept on the new base', async () => {
  const idb = memStore();
  const j = new DraftJournal([idb]);
  await j.write({ rootId: R, path: 'n.md', text: 'T1', baseHash: 'h0' });
  // The save of T2 lands while the store still holds T1 (written by this window): deleted.
  await j.afterSave({ rootId: R, path: 'n.md', text: 'T2', baseHash: 'h1' }, 'T2');
  assert.equal(idb.map.size, 0);
  // A save of older text while the editor holds newer typing: kept, on the new base.
  await j.write({ rootId: R, path: 'n.md', text: 'T3', baseHash: 'h1' });
  await j.afterSave({ rootId: R, path: 'n.md', text: 'T3', baseHash: 'h2' }, 'T2.5');
  assert.equal(idb.map.get(draftKey(R, 'n.md'))?.text, 'T3');
  assert.equal(idb.map.get(draftKey(R, 'n.md'))?.baseHash, 'h2');
});

test('after a save with nothing journaled, no delete is sent (M-7)', async () => {
  const srv = memStore();
  const j = new DraftJournal([srv]);
  await j.afterSave({ rootId: R, path: 'n.md', text: 'x' }, 'x');
  assert.deepEqual(srv.calls, []);
});

test('a rename takes the draft to the new path', async () => {
  const idb = memStore();
  const j = new DraftJournal([idb]);
  await j.write({ rootId: R, path: 'old.md', text: 'x' });
  await j.rename(R, 'old.md', 'dir/new.md');
  assert.equal(idb.map.get(draftKey(R, 'old.md')), undefined);
  assert.equal(idb.map.get(draftKey(R, 'dir/new.md'))?.text, 'x');
});

test('flushNow writes IndexedDB at once and hands the server copy to the beacon', async () => {
  const idb = memStore();
  const srv = memStore();
  const sent: Draft[] = [];
  const j = new DraftJournal([idb, srv], () => 7, (d) => (sent.push(d), true));
  j.flushNow({ rootId: R, path: 'n.md', text: 'last words' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(idb.map.get(draftKey(R, 'n.md'))?.text, 'last words');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].savedAt, 7);
  assert.equal(sent[0].textHash, H('last words'));
  // Sent once already, but a second hide sends again (the beacon may have failed).
  j.flushNow({ rootId: R, path: 'n.md', text: 'last words' });
  assert.equal(sent.length, 2);
  assert.equal(srv.calls.length, 0, 'the server copy goes by beacon, not a normal request');
});

test('recovery lists drafts that differ from the note, newest copy first, and drops equal ones', async () => {
  const idb = memStore();
  const srv = memStore();
  await idb.put({ rootId: R, path: 'a.md', text: 'old typing', baseHash: 'ha', savedAt: 1 });
  await srv.put({ rootId: R, path: 'a.md', text: 'newer typing', baseHash: 'ha', savedAt: 5 });
  await srv.put({ rootId: R, path: 'same.md', text: 'on disk', baseHash: 'hs', savedAt: 3 });
  await srv.put({ rootId: R, path: 'gone.md', text: 'lost?', baseHash: 'hg', savedAt: 2 });
  await srv.put({ rootId: 'other', path: 'x.md', text: 'elsewhere', savedAt: 9 });
  const disk: Record<string, { text: string; hash: string }> = {
    'a.md': { text: 'before', hash: 'ha' },
    'same.md': { text: 'on disk', hash: 'hs2' },
  };
  const found = await findRecoverable({
    rootId: R,
    stores: [idb, srv],
    readNote: async (p) => disk[p] ?? null,
    remove: (r, p, texts) => new DraftJournal([idb, srv]).remove(r, p, texts),
  });
  assert.deepEqual(
    found.map((f) => [f.draft.path, f.draft.text, f.disk?.text ?? null, f.changed]),
    [
      ['a.md', 'newer typing', 'before', false],
      ['gone.md', 'lost?', null, false],
    ]
  );
  assert.deepEqual(found[0].texts.sort(), ['newer typing', 'old typing'], 'every copy is dealt with together');
  assert.equal(srv.map.has(draftKey(R, 'same.md')), false, 'equal to the note: deleted');
  assert.equal(srv.map.has(draftKey('other', 'x.md')), true, 'another notes folder: untouched');
});

test('recovery marks a note that changed since the draft, and keeps drafts it cannot check', async () => {
  const srv = memStore();
  await srv.put({ rootId: R, path: 'a.md', text: 't', baseHash: 'h1', savedAt: 1 });
  await srv.put({ rootId: R, path: 'b.md', text: 't', baseHash: 'h1', savedAt: 1 });
  const found = await findRecoverable({
    rootId: R,
    stores: [srv],
    readNote: async (p) => {
      if (p === 'b.md') throw new Error('503');
      return { text: 'other', hash: 'h2' };
    },
    remove: async () => assert.fail('nothing equal to delete'),
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].changed, true);
  assert.equal(srv.map.has(draftKey(R, 'b.md')), true);
});

test('recovery for one note looks only at that note', async () => {
  const srv = memStore();
  await srv.put({ rootId: R, path: 'a.md', text: 't', baseHash: 'h', savedAt: 1 });
  await srv.put({ rootId: R, path: 'b.md', text: 't', baseHash: 'h', savedAt: 1 });
  const found = await findRecoverable({
    rootId: R,
    stores: [srv],
    readNote: async () => ({ text: 'x', hash: 'h' }),
    remove: async () => {},
    onlyPath: 'b.md',
  });
  assert.deepEqual(found.map((f) => f.draft.path), ['b.md']);
  // Put off with "Later": left out.
  const later = await findRecoverable({
    rootId: R,
    stores: [srv],
    readNote: async () => ({ text: 'x', hash: 'h' }),
    remove: async () => {},
    skip: (key) => key === draftKey(R, 'a.md'),
  });
  assert.deepEqual(later.map((f) => f.draft.path), ['b.md']);
});

test('recovered note names count up and keep the folder', () => {
  assert.equal(recoveredNoteName('dir/n.md', 'ko', 1), 'dir/n (되살린 글).md');
  assert.equal(recoveredNoteName('n.md', 'ko', 2), 'n (되살린 글 2).md');
  assert.equal(recoveredNoteName('n.md', 'en', 1), 'n (recovered).md');
});

test('save as a new note takes the first free name and never overwrites', async () => {
  const taken = new Set(['n (recovered).md']);
  const made: string[] = [];
  const res = await saveAsNewNote({
    path: 'n.md',
    text: 'kept',
    lang: 'en',
    create: async (name, text) => {
      if (taken.has(name)) throw Object.assign(new Error('exists'), { status: 409 });
      made.push(`${name}:${text}`);
      return name;
    },
    isTaken: (e) => (e as { status?: number }).status === 409,
  });
  assert.equal(res, 'n (recovered 2).md');
  assert.deepEqual(made, ['n (recovered 2).md:kept']);
});

test('restore goes into the note only when it is still the version typed on', async () => {
  const draft: Draft = { rootId: R, path: 'n.md', text: 'mine', baseHash: 'h1', savedAt: 1 };
  const saves: string[] = [];
  const base = {
    draft,
    save: async (text: string, hash: string) => void saves.push(`${text}@${hash}`),
    isConflict: (e: unknown) => (e as Error).message === '409',
    isMissing: (e: unknown) => (e as Error).message === '404',
  };
  assert.equal(await restoreIntoNote({ ...base, readNote: async () => ({ text: 'old', hash: 'h1' }) }), 'restored');
  assert.deepEqual(saves, ['mine@h1']);
  assert.equal(await restoreIntoNote({ ...base, readNote: async () => ({ text: 'new', hash: 'h2' }) }), 'changed');
  assert.equal(await restoreIntoNote({ ...base, readNote: async () => null }), 'missing');
  assert.equal(
    await restoreIntoNote({
      ...base,
      readNote: async () => ({ text: 'old', hash: 'h1' }),
      save: async () => {
        throw new Error('409');
      },
    }),
    'changed'
  );
  assert.equal(saves.length, 1);
  assert.equal(
    await restoreIntoNote({ ...base, draft: { ...draft, baseHash: undefined }, readNote: async () => ({ text: 'old', hash: 'h1' }) }),
    'changed',
    'no known base: never replace the note'
  );
});

// Fix round 2.
test('after a save: a timer write still queued (behind a slow store) is deleted too, not left stale', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const srv = memStore();
  const slow: DraftStore = { ...srv, put: async (d) => { await gate; return srv.put(d); } };
  const j = new DraftJournal([slow]);
  void j.write({ rootId: R, path: 'n.md', text: 'T' }); // the 2 s timer, still queued
  const done = j.afterSave({ rootId: R, path: 'n.md', text: 'T' }, 'T');
  release();
  await done;
  await j.idle();
  assert.equal(srv.map.size, 0, 'the save of the same text deletes it once it lands');
});

test('the timer rewrites unchanged text once this window\'s last write is over 10 s old', async () => {
  let now = 1000;
  const idb = memStore();
  const srv = memStore();
  const a = new DraftJournal([idb, srv], () => now);
  const b = new DraftJournal([idb, srv], () => now);
  await a.write({ rootId: R, path: 'x.md', text: 'TA' });
  await b.write({ rootId: R, path: 'x.md', text: 'TB' }); // another window replaced it
  now += 5000;
  await a.write({ rootId: R, path: 'x.md', text: 'TA' });
  assert.equal(srv.map.get(draftKey(R, 'x.md'))?.text, 'TB', 'within 10 s the cache still skips');
  now += 6000;
  await a.write({ rootId: R, path: 'x.md', text: 'TA' });
  assert.equal(idb.map.get(draftKey(R, 'x.md'))?.text, 'TA', 'healed in IndexedDB');
  assert.equal(srv.map.get(draftKey(R, 'x.md'))?.text, 'TA', 'and on the server');
});

test('scanDrafts uses the notes folder the server reports now (rescan after a folder change)', async () => {
  const idb = memStore();
  const srv = memStore();
  await srv.put({ rootId: 'oldroot', path: 'a.md', text: 'old folder text', savedAt: 1 });
  await srv.put({ rootId: 'newroot', path: 'b.md', text: 'new folder text', savedAt: 2 });
  await idb.put({ rootId: 'newroot', path: 'c.md', text: 'browser copy', savedAt: 3 });
  let listed = 0;
  const found = await scanDrafts({
    listServer: async () => {
      listed++;
      return { rootId: 'newroot', drafts: await srv.list('newroot') };
    },
    fallbackRootId: 'oldroot',
    idb,
    server: srv,
    readNote: async () => ({ text: 'disk', hash: 'h' }),
    remove: async () => {},
  });
  assert.deepEqual(found.map((f) => f.draft.path).sort(), ['b.md', 'c.md']);
  assert.equal(listed, 1, 'one listing per scan');
  // Server unreachable: the notes folder of the open note, IndexedDB only.
  const offline = await scanDrafts({
    listServer: async () => {
      throw new Error('gone');
    },
    fallbackRootId: 'newroot',
    idb,
    server: { ...srv, list: async () => assert.fail('not listed twice') },
    readNote: async () => ({ text: 'disk', hash: 'h' }),
    remove: async () => {},
  });
  assert.deepEqual(offline.map((f) => f.draft.path), ['c.md']);
});
