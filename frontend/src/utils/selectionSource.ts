import { findSelectionRange, resolveSelectionInBlocks, type SourceBlock } from './markdown';
import type { FollowUpSelection } from '../types';

/**
 * DOM helpers that map a selection in rendered Markdown (rendered with
 * RichMarkdown `sourcePositions`) back to offsets in the Markdown source.
 */

function elementOf(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function blockOf(el: Element | null): SourceBlock | null {
  const start = Number(el?.getAttribute('data-src-start'));
  const end = Number(el?.getAttribute('data-src-end'));
  if (!el || !Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start, end };
}

/** Chain of source-mapped ancestors from innermost to outermost (inside root). */
function sourceAncestors(node: Node, root: Element): Element[] {
  const chain: Element[] = [];
  let el = elementOf(node);
  while (el && el !== root && root.contains(el)) {
    if (el.hasAttribute('data-src-start')) chain.push(el);
    el = el.parentElement;
  }
  return chain;
}

/** Finds the source offsets of the current selection inside `root`. */
export function selectionToSourceRange(
  range: Range,
  root: Element,
  markdown: string,
  selection: FollowUpSelection
): { start: number; end: number } | null {
  const startChain = sourceAncestors(range.startContainer, root);
  const endChain = sourceAncestors(range.endContainer, root);
  const sb = blockOf(startChain[0] ?? null);
  const eb = blockOf(endChain[0] ?? null);
  if (!sb || !eb) return null;
  return resolveSelectionInBlocks(markdown, sb, eb, selection);
}

/**
 * Returns the Markdown source for the selected part of a rendered message, so a
 * partial copy keeps headings, lists, bold, tables and so on. Falls back to the
 * plain selected text.
 */
export function selectionToMarkdown(range: Range, root: Element, markdown: string): string {
  const plain = range.toString().trim();
  const startChain = sourceAncestors(range.startContainer, root);
  const endChain = sourceAncestors(range.endContainer, root);
  if (startChain.length === 0 || endChain.length === 0) return plain;

  // Same innermost block: take the matching piece of that block's source.
  if (startChain[0] === endChain[0]) {
    const block = blockOf(startChain[0]);
    if (!block) return plain;
    const slice = markdown.slice(block.start, block.end);
    const local = findSelectionRange(slice, { text: plain });
    if (!local) return plain;
    // Whole block selected -> keep its own syntax (heading marks, list bullet...)
    const blockText = (startChain[0].textContent || '').trim();
    if (blockText === plain) return slice.trim();
    return slice.slice(local.start, local.end).trim();
  }

  // Different blocks: find the closest common source-mapped ancestor and take
  // its children that contain the start and end (whole blocks keep structure).
  const endSet = new Set(endChain);
  let commonIdx = -1;
  for (let i = 0; i < startChain.length; i++) {
    if (endSet.has(startChain[i])) {
      commonIdx = i;
      break;
    }
  }
  let first: Element | undefined;
  let last: Element | undefined;
  if (commonIdx === -1) {
    first = startChain[startChain.length - 1];
    last = endChain[endChain.length - 1];
  } else {
    const common = startChain[commonIdx];
    first = startChain[commonIdx - 1] ?? common;
    const endCommonIdx = endChain.indexOf(common);
    last = endChain[endCommonIdx - 1] ?? common;
  }
  const a = blockOf(first ?? null);
  const b = blockOf(last ?? null);
  if (!a || !b) return plain;
  const start = Math.min(a.start, b.start);
  const end = Math.max(a.end, b.end);
  const result = markdown.slice(start, end).trim();
  return result || plain;
}
