import { ownEnd } from './clipRange.ts';

export interface ClipUnit {
  el: HTMLElement;
  start: number;
  end: number;
}

/** Blocks whose insides are never picked on their own. */
const WHOLE = 'p, table, blockquote, details, div[data-src-start]';
/** Candidates: headings, paragraphs, every list item, tables, code blocks / callouts
 *  (div wrappers with source offsets), quotes and details — all carrying data-src-*. */
const CANDIDATES =
  'h1[data-src-start], h2[data-src-start], h3[data-src-start], h4[data-src-start], h5[data-src-start], h6[data-src-start], ' +
  'p[data-src-start], li[data-src-start], table[data-src-start], blockquote[data-src-start], ' +
  'details[data-src-start], div[data-src-start]';

function num(el: Element, name: string): number | null {
  const v = Number(el.getAttribute(name));
  return el.hasAttribute(name) && Number.isFinite(v) ? v : null;
}

/** Whether `el` sits inside an element matching `selector` that is itself inside `root`. */
function inside(root: Element, el: Element, selector: string): boolean {
  const host = el.parentElement?.closest(selector);
  return Boolean(host && host !== root && root.contains(host));
}

/** The pickable "line" blocks of a rendered answer, in DOM order, with their source ranges. */
export function collectClipUnits(root: Element): ClipUnit[] {
  const units: ClipUnit[] = [];
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(CANDIDATES))) {
    if (inside(root, el, WHOLE)) continue;
    if (el.tagName === 'P' && inside(root, el, 'li')) continue;
    const start = num(el, 'data-src-start');
    const end = num(el, 'data-src-end');
    if (start === null || end === null || end < start) continue;
    let unitEnd = end;
    if (el.tagName === 'LI') {
      // Child blocks picked on their own (nested lists, code blocks, tables, quotes, details) are
      // cut off the item, so a block shown as "out" never comes along with its item.
      const children = el.querySelectorAll(':scope > [data-src-start]:not(p)');
      unitEnd = ownEnd(start, end, Array.from(children, (c) => num(c, 'data-src-start')));
    }
    units.push({ el, start, end: unitEnd });
  }
  return units;
}
