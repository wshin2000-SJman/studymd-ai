import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  copyNoteName,
  diskCheckAction,
  KeepBothError,
  keepBothKeepingText,
  minimalChange,
  notesFolderProblem,
  reloadKeepingText,
  toEditorText,
} from '../src/utils/noteSafety.ts';
import { adoptLandedSave } from '../src/utils/noteSwitch.ts';

/**
 * Applies a change the way CodeMirror does: the inserted text is split into lines on its own
 * (\r\n, \r and \n are each one break), and the editor's doc itself only has \n.
 */
function applyLikeEditor(doc: string, change: { from: number; to: number; insert: string }): string {
  return doc.slice(0, change.from) + change.insert.replace(/\r\n?/g, '\n') + doc.slice(change.to);
}

test('toEditorText: CRLF, a lone CR and a BOM become plain \\n text', () => {
  assert.equal(toEditorText('﻿a\r\nb\r\nc'), 'a\nb\nc');
  assert.equal(toEditorText('a\rb'), 'a\nb');
  assert.equal(toEditorText('plain\ntext'), 'plain\ntext');
});

test('minimalChange never splits a \\r\\n pair (no stray blank line, S-H1)', () => {
  // The audit case: the editor holds LF text, the note arrives with CRLF.
  const from = 'a\nb\nc';
  const to = 'a\r\nb\r\nc';
  const change = minimalChange(from, to);
  assert.equal(applyLikeEditor(from, change), 'a\nb\nc');
  // Boundaries never sit between \r and \n.
  for (const [s, at] of [
    [from, change.from],
    [from, change.to],
  ] as const) {
    assert.ok(!(s[at - 1] === '\r' && s[at] === '\n'));
  }
  const ins = change.insert;
  assert.ok(!ins.endsWith('\r') || to[change.from + ins.length] !== '\n');
  assert.ok(!ins.startsWith('\n') || to[change.from - 1] !== '\r');
});

test('minimalChange: ordinary edits stay minimal', () => {
  assert.deepEqual(minimalChange('hello world', 'hello brave world'), { from: 6, to: 6, insert: 'brave ' });
  assert.deepEqual(minimalChange('abc', 'abc'), { from: 3, to: 3, insert: '' });
  assert.deepEqual(minimalChange('x\r\ny', 'x\r\nzy'), { from: 3, to: 3, insert: 'z' });
});

test('minimalChange round-trips random CRLF/LF texts without extra lines', () => {
  const parts = ['a', 'b', '\n', '\r\n', '\r'];
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  for (let i = 0; i < 500; i++) {
    const make = () => Array.from({ length: rnd() % 8 }, () => parts[rnd() % parts.length]).join('');
    const from = toEditorText(make());
    const to = make();
    assert.equal(applyLikeEditor(from, minimalChange(from, to)), toEditorText(to), JSON.stringify({ from, to }));
  }
});

test('copyNoteName: "Keep both" names, Korean and English', () => {
  assert.equal(copyNoteName('sub/note.md', 'ko', 1), 'sub/note (내 사본).md');
  assert.equal(copyNoteName('sub/note.md', 'ko', 2), 'sub/note (내 사본 2).md');
  assert.equal(copyNoteName('note.md', 'en', 1), 'note (my copy).md');
  assert.equal(copyNoteName('note.md', 'en', 3), 'note (my copy 3).md');
  assert.equal(copyNoteName('a.b/Note.MD', 'en', 1), 'a.b/Note (my copy).md');
});

test('diskCheckAction: what to do when the window gets focus again', () => {
  const base = { baseHash: 'h1', diskHash: 'h1', dirty: false };
  assert.equal(diskCheckAction(base), 'none');
  assert.equal(diskCheckAction({ ...base, diskHash: 'h2' }), 'reload');
  assert.equal(diskCheckAction({ ...base, diskHash: 'h2', dirty: true }), 'conflict');
  assert.equal(diskCheckAction({ ...base, dirty: true }), 'none');
  // An older server without hashes: never guess.
  assert.equal(diskCheckAction({ baseHash: undefined, diskHash: 'h2', dirty: false }), 'none');
});

test('notesFolderProblem: only a folder that is not usable is a problem', () => {
  assert.equal(notesFolderProblem(undefined), null);
  assert.equal(notesFolderProblem({ status: 'ok', path: '/n' }), null);
  assert.equal(notesFolderProblem({ status: 'missing', path: '/n' })?.status, 'missing');
  assert.equal(notesFolderProblem({ status: 'fallback', path: '/d', configured: '/n' })?.status, 'fallback');
});

test('adoptLandedSave also adopts the file hash when the server sends one', () => {
  assert.deepEqual(
    adoptLandedSave({ path: 'a.md', body: 'hi' }, 'a.md', { content: 'hi', mtime: 4, hash: 'abc' }),
    { baseMtime: 4, lastSavedBody: 'hi', baseHash: 'abc' }
  );
});

// Fix round 1 (I-2): typing while "Reload" / "Keep both" waits for the server is never lost.

/** A fake editor whose text changes while each server call is in flight. */
function typingEditor(start: string, typedDuringCalls: string[]) {
  const ed = { text: start };
  const typeNext = () => {
    const t = typedDuringCalls.shift();
    if (t !== undefined) ed.text += t;
  };
  return { ed, typeNext };
}

test('reloadKeepingText: the history copy holds every keystroke, then reloads', async () => {
  const { ed, typeNext } = typingEditor('saved + typed', [' + more', ' + even more']);
  const kept: string[] = [];
  let reloaded = false;
  const result = await reloadKeepingText({
    current: () => ed.text,
    saved: () => 'saved',
    snapshot: async (text) => {
      kept.push(text);
      typeNext(); // the user keeps typing while the copy is written
    },
    reload: async () => {
      reloaded = true;
      return true;
    },
  });
  assert.equal(result, 'saved');
  assert.equal(kept[kept.length - 1], 'saved + typed + more + even more');
  assert.ok(reloaded);
});

test('reloadKeepingText: no unsaved text -> no copy; a failed copy -> no reload', async () => {
  const calls: string[] = [];
  assert.equal(
    await reloadKeepingText({
      current: () => 'same',
      saved: () => 'same',
      snapshot: async () => void calls.push('snap'),
      reload: async () => (calls.push('reload'), true),
    }),
    'saved'
  );
  assert.deepEqual(calls, ['reload']);
  await assert.rejects(
    reloadKeepingText({
      current: () => 'mine',
      saved: () => 'disk',
      snapshot: async () => {
        throw new Error('disk full');
      },
      reload: async () => {
        throw new Error('must not reload');
      },
    }),
    /disk full/
  );
});

test('reloadKeepingText: text that never stops changing is not reloaded', async () => {
  let n = 0;
  const result = await reloadKeepingText({
    current: () => `typing ${n}`,
    saved: () => 'disk',
    snapshot: async () => {
      n += 1;
    },
    reload: async () => {
      throw new Error('must not reload');
    },
  });
  assert.equal(result, 'failed');
});

test('keepBothKeepingText: the copy ends with every keystroke, then reloads', async () => {
  const { ed, typeNext } = typingEditor('mine', [' + typed while creating', ' + typed while updating']);
  const files = new Map<string, string>();
  const names: string[] = [];
  const result = await keepBothKeepingText({
    current: () => ed.text,
    create: async (n, text) => {
      const name = `note (copy ${n}).md`;
      names.push(name);
      if (n === 1) {
        const err = new Error('exists') as Error & { status: number };
        err.status = 409;
        throw err;
      }
      files.set(name, text);
      typeNext();
      return { path: name, hash: `h-${text.length}` };
    },
    update: async (path, text) => {
      files.set(path, text);
      typeNext();
      return { hash: `h-${text.length}` };
    },
    isTaken: (err) => (err as { status?: number }).status === 409,
    reload: async () => true,
  });
  assert.deepEqual(result, { path: 'note (copy 2).md' });
  assert.equal(files.get('note (copy 2).md'), 'mine + typed while creating + typed while updating');
});

// Fix round 2 (N-1): failures say what happened in words the app can translate.
test('keepBothKeepingText: no free name / text kept changing are typed errors (copy named)', async () => {
  await assert.rejects(
    keepBothKeepingText({
      current: () => 'x',
      create: async () => {
        throw Object.assign(new Error('exists'), { status: 409 });
      },
      update: async () => ({}),
      isTaken: () => true,
      reload: async () => true,
    }),
    (err: unknown) => err instanceof KeepBothError && err.kind === 'no_free_name'
  );
  let n = 0;
  let reloaded = false;
  await assert.rejects(
    keepBothKeepingText({
      current: () => `typing ${n++}`,
      create: async () => ({ path: 'a (my copy).md', hash: 'h' }),
      update: async () => ({ hash: 'h2' }),
      isTaken: () => false,
      reload: async () => (reloaded = true),
    }),
    (err: unknown) => err instanceof KeepBothError && err.kind === 'kept_changing' && err.copyPath === 'a (my copy).md'
  );
  assert.equal(reloaded, false, 'the original is not reloaded while the text keeps changing');
});
