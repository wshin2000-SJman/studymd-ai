import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { WidgetType, type DecorationSet } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { dropSpotField } from '../src/components/dropSpotField.ts';

const M = '<!-- mtl-drop-spot -->';

class FakeWidget extends WidgetType {
  readonly virtual: boolean;
  constructor(virtual: boolean) {
    super();
    this.virtual = virtual;
  }
  eq(other: FakeWidget): boolean {
    return other.virtual === this.virtual;
  }
  toDOM(): HTMLElement {
    throw new Error('no DOM in node tests');
  }
}

const field = dropSpotField((virtual) => new FakeWidget(virtual));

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
  const set: DecorationSet = state.field(field);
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

test('dropSpotField: read-only -> no pin', () => {
  assert.deepEqual(pins(make('a\n')), [{ from: 2, to: 2, virtual: true }]);
  assert.deepEqual(pins(make('a\n', true)), []);
  assert.deepEqual(pins(make(`a\n${M}\n`, true)), []);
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
