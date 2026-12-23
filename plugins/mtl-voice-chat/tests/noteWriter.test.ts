import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NoteWriter } from '../src/noteWriter.ts';
import { SUMMARY_FAILED } from '../src/transcript.ts';
import type { Turn } from '../src/transcript.ts';

const started = new Date(2026, 11, 23, 14, 5);
const t1: Turn[] = [{ role: 'me', text: 'q1' }, { role: 'ai', text: 'a1' }];
const t2: Turn[] = [...t1, { role: 'me', text: 'q2' }, { role: 'ai', text: 'a2' }];

function fake(opts: { createClash?: number; saveFail?: number[]; saveStatus?: number } = {}) {
  const log: string[] = [];
  const created: { name: string; content: string }[] = [];
  const saved: { path: string; content: string; base: number }[] = [];
  let clash = opts.createClash ?? 0;
  let saveCalls = 0;
  let mtime = 100;
  let active = 0;
  let overlap = false;
  const api = {
    async createNote(name: string, content: string) {
      log.push('create ' + name);
      if (clash > 0) { clash--; throw Object.assign(new Error('exists'), { status: 409 }); }
      created.push({ name, content });
      return { path: name, name, content, updated_at: '', mtime: ++mtime };
    },
    async saveNote(path: string, content: string, base: number) {
      if (++active > 1) overlap = true;
      await new Promise((r) => setTimeout(r, 5));
      active--;
      saveCalls++;
      if (opts.saveFail?.includes(saveCalls)) throw Object.assign(new Error('changed'), { status: opts.saveStatus ?? 409 });
      log.push('save ' + path);
      saved.push({ path, content, base });
      return { path, name: path, content, updated_at: '', mtime: ++mtime };
    },
  };
  return { api, log, created, saved, overlapped: () => overlap };
}

test('first_save_creates_with_suffix_on_name_clash', async () => {
  const f = fake({ createClash: 1 });
  const w = new NoteWriter(f.api, 'F', started, 'ko', () => {});
  await w.save(t1);
  assert.equal(f.log[0], 'create F/2026-12-23_1405_음성대화.md');
  assert.ok(w.path?.endsWith('_2.md'));
});

test('later_saves_put_with_base_mtime', async () => {
  const f = fake();
  const w = new NoteWriter(f.api, 'F', started, 'en', () => {});
  await w.save(t1);
  await w.save(t2, SUMMARY_FAILED);
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].base, 101);
  assert.equal(f.saved[0].path, w.path);
  assert.ok(f.saved[0].content.includes('q2'));
});

test('conflict_moves_whole_conversation_to_new_note', async () => {
  const f = fake({ saveFail: [1] });
  const msgs: string[] = [];
  const w = new NoteWriter(f.api, 'F', started, 'ko', (m) => msgs.push(m));
  await w.save(t1);
  const first = w.path;
  await w.save(t2);
  assert.equal(msgs.length, 1);
  assert.equal(f.created.length, 2);
  assert.ok(f.created[1].name.endsWith('_2.md'));
  assert.ok(f.created[1].content.includes('q1') && f.created[1].content.includes('a2'));
  assert.notEqual(w.path, first);
  assert.equal(f.saved.length, 0);
  await w.save(t2);
  assert.equal(f.saved[0].path, w.path);
});

test('saves_are_serialized', async () => {
  const f = fake();
  const w = new NoteWriter(f.api, 'F', started, 'ko', () => {});
  await w.save(t1);
  await Promise.all([w.save(t2), w.save(t2, 'x')]);
  assert.equal(f.saved.length, 2);
  assert.ok(f.saved[1].content.includes('## 요약 정리'));
  assert.equal(f.overlapped(), false);
});

test('no_turns_no_note', async () => {
  const f = fake();
  const w = new NoteWriter(f.api, 'F', started, 'ko', () => {});
  await w.save([]);
  assert.equal(f.log.length, 0);
  assert.equal(w.path, null);
});

test('gives_up_after_20_name_clashes', async () => {
  const f = fake({ createClash: 99 });
  const w = new NoteWriter(f.api, 'F', started, 'ko', () => {});
  await assert.rejects(w.save(t1));
  assert.equal(f.log.length, 20);
});

test('deleted_note_404_moves_whole_conversation_to_new_note', async () => {
  const f = fake({ saveFail: [1], saveStatus: 404 });
  const msgs: string[] = [];
  const w = new NoteWriter(f.api, 'F', started, 'en', (m) => msgs.push(m));
  await w.save(t1);
  const first = w.path;
  await w.save(t2);
  assert.deepEqual(msgs, ['The note was changed elsewhere, so the chat continues in a new note.']);
  assert.equal(f.created.length, 2);
  assert.ok(f.created[1].name.endsWith('_2.md'));
  assert.ok(f.created[1].content.includes('q1') && f.created[1].content.includes('a2'));
  assert.notEqual(w.path, first);
  // later turns keep going in the new note
  await w.save(t2, 'sum');
  assert.equal(f.saved[0].path, w.path);
  assert.ok(f.saved[0].content.includes('## Summary'));
  assert.equal(msgs.length, 1);
});

test('other_failure_rejects_that_save_and_the_next_save_still_runs', async () => {
  const f = fake({ saveFail: [1], saveStatus: 500 });
  const msgs: string[] = [];
  const w = new NoteWriter(f.api, 'F', started, 'ko', (m) => msgs.push(m));
  await w.save(t1);
  const first = w.path;
  await assert.rejects(w.save(t2), /changed/);
  await w.save(t2);
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].path, first);
  assert.equal(f.created.length, 1);
  assert.equal(msgs.length, 0);
});
