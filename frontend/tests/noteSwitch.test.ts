import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adoptLandedSave, keepTextBeforeClosing, loadIfStillIdle, switchNote, type LeaveResult } from '../src/utils/noteSwitch.ts';

test('adoptLandedSave: disk equals the unanswered text -> adopt its mtime', () => {
  assert.deepEqual(
    adoptLandedSave({ path: 'a.md', body: 'hello' }, 'a.md', { content: 'hello', mtime: 42 }),
    { baseMtime: 42, lastSavedBody: 'hello' }
  );
});

test('adoptLandedSave: no check, other path, other text or no mtime -> null', () => {
  assert.equal(adoptLandedSave(null, 'a.md', { content: 'x', mtime: 1 }), null);
  assert.equal(adoptLandedSave({ path: 'b.md', body: 'x' }, 'a.md', { content: 'x', mtime: 1 }), null);
  assert.equal(adoptLandedSave({ path: 'a.md', body: 'new' }, 'a.md', { content: 'old', mtime: 1 }), null);
  assert.equal(adoptLandedSave({ path: 'a.md', body: 'x' }, 'a.md', { content: 'x' }), null);
});

/** A fake editor: `typing` runs while each save is "in flight". */
function fakeEditor(opts: {
  text?: string;
  saved?: string;
  results?: LeaveResult[];
  onSave?: (n: number, ed: { text: string }) => void;
  failSaving?: boolean;
}) {
  const ed = { text: opts.text ?? 'a', saved: opts.saved ?? 'a', saves: 0, shown: null as string | null };
  const results = [...(opts.results ?? [])];
  const controller = new AbortController();
  return {
    ed,
    controller,
    deps: {
      save: async (): Promise<LeaveResult> => {
        if (ed.text === ed.saved) return results.shift() ?? 'ok';
        ed.saves += 1;
        const sending = ed.text;
        opts.onSave?.(ed.saves, ed);
        const r = results.shift() ?? 'ok';
        if (r === 'ok' && !opts.failSaving) ed.saved = sending;
        return r;
      },
      fetch: async () => ({ data: 'B', signal: controller.signal }),
      isSameNote: () => true,
      hasUnsavedEdits: () => ed.text !== ed.saved,
      currentText: () => ed.text,
      show: (d: string) => {
        ed.shown = d;
      },
    },
  };
}

test('switchNote: typing during the load and during each save is all saved before switching', async () => {
  const f = fakeEditor({
    text: 'a1',
    saved: 'a',
    // While saves 1 and 2 are in flight the user keeps typing.
    onSave: (n, ed) => {
      if (n <= 2) ed.text += '+';
    },
  });
  const realFetch = f.deps.fetch;
  f.deps.fetch = async () => {
    f.ed.text += ' typed-during-load';
    return realFetch();
  };
  assert.equal(await switchNote(f.deps), true);
  assert.equal(f.ed.saved, f.ed.text, 'every keystroke reached the disk');
  assert.equal(f.ed.shown, 'B');
  assert.equal(f.ed.saves, 3);
});

test('switchNote: "stay" at any point keeps the old note', async () => {
  const first = fakeEditor({ text: 'a1', results: ['stay'] });
  assert.equal(await switchNote(first.deps), false);
  assert.equal(first.ed.shown, null);

  const later = fakeEditor({ text: 'a1', results: ['ok', 'stay'], onSave: (n, ed) => {
    if (n === 1) ed.text += '+';
  } });
  assert.equal(await switchNote(later.deps), false);
  assert.equal(later.ed.shown, null);
});

test('switchNote: "discard" stops saving and switches', async () => {
  const f = fakeEditor({ text: 'a1', results: ['ok', 'discard'], onSave: (n, ed) => {
    if (n === 1) ed.text += '+';
  } });
  assert.equal(await switchNote(f.deps), true);
  assert.equal(f.ed.shown, 'B');
  assert.equal(f.ed.saves, 2);
});

test('switchNote: a first "discard" does not try saving again after the load', async () => {
  const f = fakeEditor({ text: 'a1', results: ['discard'] });
  f.deps.fetch = async () => {
    f.ed.text += 'x';
    return { data: 'B', signal: f.controller.signal };
  };
  assert.equal(await switchNote(f.deps), true);
  assert.equal(f.ed.saves, 1);
});

test('switchNote: a save that says ok but saves nothing (still dirty) does not spin and does not switch', async () => {
  // e.g. skipped because a conflict dialog is waiting: switching would drop the text.
  const f = fakeEditor({ text: 'a1', failSaving: true });
  assert.equal(await switchNote(f.deps), false);
  assert.equal(f.ed.shown, null);
  assert.equal(f.ed.saves, 2, 'one save before the load, one retry after, then stop');
});

test('switchNote: undo back to the same text during a superseded save -> no switch', async () => {
  const f = fakeEditor({ text: 'b', saved: 'b' });
  f.deps.fetch = async () => {
    f.ed.text = 'b2'; // typed while the next note loads
    return { data: 'B', signal: f.controller.signal };
  };
  f.deps.save = async () => {
    if (f.ed.text === f.ed.saved) return 'ok';
    f.ed.saves += 1;
    // Typed and undone while the save was queued; the save was superseded and wrote nothing.
    f.ed.text = 'b2x';
    f.ed.text = 'b2';
    return 'ok';
  };
  assert.equal(await switchNote(f.deps), false);
  assert.equal(f.ed.shown, null);
  assert.equal(f.ed.saves, 1);
});

test('switchNote: aborted load or failed load shows nothing', async () => {
  const f = fakeEditor({});
  f.controller.abort();
  assert.equal(await switchNote(f.deps), false);
  assert.equal(f.ed.shown, null);

  const g = fakeEditor({});
  g.deps.fetch = async () => null;
  assert.equal(await switchNote(g.deps), false);
});

test('switchNote: another note opened meanwhile -> no extra saves of the new one', async () => {
  const f = fakeEditor({ text: 'a1', saved: 'a' });
  let same = true;
  f.deps.fetch = async () => {
    same = false;
    return { data: 'B', signal: f.controller.signal };
  };
  f.deps.isSameNote = () => same;
  // First save happens; then the note changed, so no loop.
  assert.equal(await switchNote(f.deps), true);
  assert.equal(f.ed.saves, 1);
});

// --- loadIfStillIdle (audit M4, L6) ---

test('loadIfStillIdle: shows the loaded note when nothing changed meanwhile', async () => {
  const shown: string[] = [];
  const ok = await loadIfStillIdle({
    idle: () => true,
    fetch: async () => 'first',
    show: (d) => shown.push(d),
  });
  assert.equal(ok, true);
  assert.deepEqual(shown, ['first']);
});

test('loadIfStillIdle: the user opened a note before the load started -> no load at all', async () => {
  let fetched = 0;
  const ok = await loadIfStillIdle({
    idle: () => false,
    fetch: async () => {
      fetched += 1;
      return 'first';
    },
    show: () => assert.fail('must not show'),
  });
  assert.equal(ok, false);
  assert.equal(fetched, 0);
});

test('loadIfStillIdle: the user opened a note or typed while loading -> the typed text stays', async () => {
  const editor = { open: null as string | null, text: '' };
  const ok = await loadIfStillIdle({
    idle: () => editor.open === null,
    fetch: async () => {
      // The start-up wait: meanwhile the user opens a note and types.
      editor.open = 'mine.md';
      editor.text = 'typed';
      return 'first';
    },
    show: () => {
      editor.open = 'first.md';
      editor.text = '';
    },
  });
  assert.equal(ok, false);
  assert.deepEqual(editor, { open: 'mine.md', text: 'typed' });
});

test('loadIfStillIdle: a failed or replaced load (null) shows nothing', async () => {
  const ok = await loadIfStillIdle({
    idle: () => true,
    fetch: async () => null,
    show: () => assert.fail('must not show'),
  });
  assert.equal(ok, false);
});

// --- keepTextBeforeClosing (audit L7) ---

test('keepTextBeforeClosing: nothing unsaved -> nothing kept', async () => {
  let kept = 0;
  const r = await keepTextBeforeClosing({
    hasUnsavedEdits: () => false,
    keep: async () => {
      kept += 1;
    },
  });
  assert.equal(r, 'clean');
  assert.equal(kept, 0);
});

test('keepTextBeforeClosing: unsaved text is kept as a draft before the note is closed', async () => {
  const order: string[] = [];
  const r = await keepTextBeforeClosing({
    hasUnsavedEdits: () => true,
    keep: async () => {
      await Promise.resolve();
      order.push('kept');
    },
  });
  order.push('closed');
  assert.equal(r, 'kept');
  assert.deepEqual(order, ['kept', 'closed']);
});
