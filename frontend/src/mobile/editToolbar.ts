/**
 * Phone edit toolbar: pure text edits. Each takes the editor text and selection and returns the
 * new text and selection; the editor applies the difference as one change (so undo uses the
 * editor's own history).
 */
export type Sel = { from: number; to: number };
export type Edit = { text: string; sel: Sel };

const BOLD = '**';

/** Wraps the selection in `**`, or removes the marks when it is already bold. */
export function toggleBold(text: string, sel: Sel): Edit {
  const from = Math.min(sel.from, sel.to);
  const to = Math.max(sel.from, sel.to);
  if (from === to) {
    return { text: text.slice(0, from) + BOLD + BOLD + text.slice(to), sel: { from: from + 2, to: from + 2 } };
  }
  const inner = text.slice(from, to);
  // The selection includes the marks: **word**
  if (inner.length >= 4 && inner.startsWith(BOLD) && inner.endsWith(BOLD)) {
    const unwrapped = inner.slice(2, -2);
    return { text: text.slice(0, from) + unwrapped + text.slice(to), sel: { from, to: from + unwrapped.length } };
  }
  // The marks sit just outside the selection: **[word]**
  if (text.slice(from - 2, from) === BOLD && text.slice(to, to + 2) === BOLD && from >= 2) {
    return { text: text.slice(0, from - 2) + inner + text.slice(to + 2), sel: { from: from - 2, to: to - 2 } };
  }
  return { text: text.slice(0, from) + BOLD + inner + BOLD + text.slice(to), sel: { from: from + 2, to: to + 2 } };
}

/** Start offsets of the lines the selection touches, and where the last of them ends. */
function selectedLines(text: string, from: number, to: number): { starts: number[]; end: number } {
  // A selection that ends right at the start of a line doesn't take that line.
  const last = to > from && (to === 0 || text[to - 1] === '\n') ? to - 1 : to;
  const first = text.lastIndexOf('\n', from - 1) + 1;
  const starts = [first];
  let i = text.indexOf('\n', first);
  while (i !== -1 && i < last) {
    starts.push(i + 1);
    i = text.indexOf('\n', i + 1);
  }
  const endNl = text.indexOf('\n', Math.max(last, starts[starts.length - 1]));
  return { starts, end: endNl === -1 ? text.length : endNl };
}

const ITEM = '- ';

/** Adds `- ` to every selected line, or removes it when every selected line has it. */
export function toggleList(text: string, sel: Sel): Edit {
  const from = Math.min(sel.from, sel.to);
  const to = Math.max(sel.from, sel.to);
  const { starts, end } = selectedLines(text, from, to);
  const blockStart = starts[0];
  const lines = text.slice(blockStart, end).split('\n');
  const allHave = lines.every((l) => l.startsWith(ITEM));
  const next = lines.map((l) => (allHave ? l.slice(ITEM.length) : l.startsWith(ITEM) ? l : ITEM + l));
  const block = next.join('\n');
  const out = text.slice(0, blockStart) + block + text.slice(end);
  if (from === to) {
    const delta = allHave ? -ITEM.length : lines[0].startsWith(ITEM) ? 0 : ITEM.length;
    const cursor = Math.max(blockStart, from + delta);
    return { text: out, sel: { from: cursor, to: cursor } };
  }
  return { text: out, sel: { from: blockStart, to: blockStart + block.length } };
}

/** The cursor line's heading: none → # → ## → ### → none (deeper levels go back to none). */
export function cycleHeading(text: string, sel: Sel): Edit {
  const at = Math.min(sel.from, sel.to);
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const nl = text.indexOf('\n', lineStart);
  const line = text.slice(lineStart, nl === -1 ? text.length : nl);
  const m = /^(#{1,6})[ \t]+/.exec(line);
  const level = m ? m[1].length : 0;
  const oldPrefix = m ? m[0] : '';
  const newPrefix = level >= 3 ? '' : '#'.repeat(level + 1) + ' ';
  const rest = line.slice(oldPrefix.length);
  const out = text.slice(0, lineStart) + newPrefix + rest + text.slice(lineStart + line.length);
  const delta = newPrefix.length - oldPrefix.length;
  const shift = (p: number) => {
    if (p < lineStart || p > lineStart + line.length) return p > lineStart + line.length ? p + delta : p;
    // Inside the old prefix: put it right after the new one.
    if (p < lineStart + oldPrefix.length) return lineStart + newPrefix.length;
    return p + delta;
  };
  return { text: out, sel: { from: shift(sel.from), to: shift(sel.to) } };
}
