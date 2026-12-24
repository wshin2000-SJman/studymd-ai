import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Compartment, EditorState } from '@codemirror/state';
import { WidgetType, type DecorationSet } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { dropSpotField } from '../src/components/dropSpotField.ts';

const M = '<!-- mtl-drop-spot -->';

class FakeWidget extends WidgetType {
  readonly virtual: boolean;
  readonly readOnly: boolean;
  constructor(virtual: boolean, readOnly = false) {
    super();
    this.virtual = virtual;
    this.readOnly = readOnly;
  }
  eq(other: FakeWidget): boolean {
    return other.virtual === this.virtual && other.readOnly === this.readOnly;
  }
  toDOM(): HTMLElement {
    throw new Error('no DOM in node tests');
  }
}

const field = dropSpotField((virtual, readOnly) => new FakeWidget(virtual, readOnly));

function make(doc: string, readOnly = false): EditorState {
  return EditorState.create({ doc, extensions: [markdown(), field, EditorState.readOnly.of(readOnly)] });
}

interface Pin {
  from: number;
  to: number;
  virtual: boolean;
}
function pins(state: EditorState): Pin[] {
  const out: Pin[] = [];
  const set: DecorationSet = state.field(field).deco;
  set.between(0, state.doc.length, (from, to, deco) => {
    out.push({ from, to, virtual: (deco.spec.widget as FakeWidget).virtual });
  });
  return out;
}

test('dropSpotField: no marker -> one virtual pin at the end, text unchanged', () => {
  const doc = 'a\n\nb\n';
  const state = make(doc);
  assert.equal(state.doc.toString(), doc);
  assert.deepEqual(pins(state), [{ from: doc.length, to: doc.length, virtual: true }]);
});

test('dropSpotField: empty note -> virtual pin at 0', () => {
  assert.deepEqual(pins(make('')), [{ from: 0, to: 0, virtual: true }]);
});

test('dropSpotField: a marker line -> one real pin on that line', () => {
  const doc = `a\n${M}\nb`;
  const state = make(doc);
  assert.equal(state.doc.toString(), doc);
  assert.deepEqual(pins(state), [{ from: 2, to: 2 + M.length, virtual: false }]);
});

test('dropSpotField: a marker inside a code fence does not count', () => {
  const doc = `\`\`\`\n${M}\n\`\`\`\n`;
  assert.deepEqual(pins(make(doc)), [{ from: doc.length, to: doc.length, virtual: true }]);
});

test('dropSpotField: read-only -> no virtual pin; a real marker shows as a fixed pin', () => {
  assert.deepEqual(pins(make('a\n')), [{ from: 2, to: 2, virtual: true }]);
  assert.deepEqual(pins(make('a\n', true)), []);
  const ro = make(`a\n${M}\n`, true);
  assert.deepEqual(pins(ro), [{ from: 2, to: 2 + M.length, virtual: false }]);
  const widgets: FakeWidget[] = [];
  ro.field(field).deco.between(0, ro.doc.length, (_f, _t, deco) => {
    widgets.push(deco.spec.widget as FakeWidget);
  });
  assert.equal(widgets[0].readOnly, true);
  const rw = make(`a\n${M}\n`);
  rw.field(field).deco.between(0, rw.doc.length, (_f, _t, deco) => {
    assert.equal((deco.spec.widget as FakeWidget).readOnly, false);
  });
});

test('dropSpotField: read-only flip and a text change in one transaction looks for the marker again', () => {
  const ro = new Compartment();
  const mk = (doc: string, readOnly: boolean) =>
    EditorState.create({ doc, extensions: [markdown(), field, ro.of(EditorState.readOnly.of(readOnly))] });
  // Marker added in the same transaction that makes the note editable.
  let state = mk('a\nb', true);
  state = state.update({ changes: { from: 1, insert: `\n${M}` }, effects: ro.reconfigure(EditorState.readOnly.of(false)) }).state;
  assert.deepEqual(pins(state), [{ from: 2, to: 2 + M.length, virtual: false }]);
  // Marker removed in the same transaction that makes the note editable again.
  state = mk(`a\n${M}\nb`, true);
  state = state.update({ changes: { from: 1, to: 2 + M.length }, effects: ro.reconfigure(EditorState.readOnly.of(false)) }).state;
  assert.equal(state.doc.toString(), 'a\nb');
  assert.deepEqual(pins(state), [{ from: 3, to: 3, virtual: true }]);
});

test('dropSpotField: adding and removing the marker switches real <-> virtual', () => {
  let state = make('a\nb');
  state = state.update({ changes: { from: 1, insert: `\n${M}` } }).state;
  assert.equal(state.doc.toString(), `a\n${M}\nb`);
  assert.deepEqual(pins(state), [{ from: 2, to: 2 + M.length, virtual: false }]);
  state = state.update({ changes: { from: 1, to: 2 + M.length } }).state;
  assert.equal(state.doc.toString(), 'a\nb');
  assert.deepEqual(pins(state), [{ from: 3, to: 3, virtual: true }]);
});

test('dropSpotField: typing at the end keeps the virtual pin at the end', () => {
  let state = make('a');
  state = state.update({ changes: { from: 1, insert: 'bc' } }).state;
  assert.deepEqual(pins(state), [{ from: 3, to: 3, virtual: true }]);
});

test('dropSpotField: a marker inside $$ or indented 4 spaces does not count (same rule as insertion)', () => {
  const math = `$$\n${M}\n$$\n`;
  assert.deepEqual(pins(make(math)), [{ from: math.length, to: math.length, virtual: true }]);
  const indented = `- a\n\n    ${M}\n`;
  assert.deepEqual(pins(make(indented)), [{ from: indented.length, to: indented.length, virtual: true }]);
  // A real marker after the math block is the one shown.
  const both = `$$\n${M}\n$$\n\n${M}\n`;
  const at = both.lastIndexOf(M);
  assert.deepEqual(pins(make(both)), [{ from: at, to: at + M.length, virtual: false }]);
});

test('dropSpotField: closing a $$ block around the marker turns the pin virtual', () => {
  let state = make(`${M}\n`);
  assert.equal(pins(state)[0].virtual, false);
  state = state.update({ changes: { from: 0, insert: '$$\n' } }).state;
  state = state.update({ changes: { from: state.doc.length, insert: '$$\n' } }).state;
  assert.equal(pins(state)[0].virtual, true);
});

test('dropSpotField: typing on a $$x$$ line or a $$ line does not rebuild (no whole-note scan)', () => {
  let builds = 0;
  const counted = dropSpotField((virtual) => {
    builds++;
    return new FakeWidget(virtual);
  });
  const mk = (doc: string) => EditorState.create({ doc, extensions: [markdown(), counted] });
  // A marker note: typing inside one-line display math only maps the pin.
  let state = mk(`a\n\n$$E=mc^2$$\n\n${M}\n`);
  const after = builds;
  const at = state.doc.toString().indexOf('mc^2');
  state = state.update({ changes: { from: at, insert: 'x' } }).state;
  state = state.update({ changes: { from: at, to: at + 1 } }).state;
  assert.equal(builds, after);
  assert.equal(state.field(counted).deco.size, 1);
  // A note without marker text: even a lone $$ line never rebuilds.
  state = mk('a\n\nb\n');
  const before = builds;
  state = state.update({ changes: { from: 0, insert: '$$\n' } }).state;
  state = state.update({ changes: { from: state.doc.length, insert: '$$\n' } }).state;
  assert.equal(builds, before);
  const pin = state.field(counted).deco.iter();
  assert.equal(pin.from, state.doc.length);
  // With a marker, a lone $$ line does rebuild (it can change which marker counts).
  state = mk(`${M}\n`);
  const b2 = builds;
  state = state.update({ changes: { from: 0, insert: '$$\n' } }).state;
  assert.equal(builds, b2 + 1);
});
