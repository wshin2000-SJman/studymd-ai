import { findPath, noteLinkTarget, resolveNoteLink } from '../utils/noteLink.ts';

export type FileKind = 'md' | 'html' | 'pdf';

/** The server's kind, or guessed from the name (same rule as FileRow's `kindOf`). */
function kindOf(kind: string | undefined, path: string): FileKind {
  if (kind === 'md' || kind === 'html' || kind === 'pdf') return kind;
  if (/\.pdf$/i.test(path)) return 'pdf';
  if (/\.html?$/i.test(path)) return 'html';
  return 'md';
}

/**
 * Phone reader only: where an ordinary Markdown link goes. Notes resolve exactly as on the
 * desktop (`resolveNoteLink`); then an `.html`/`.htm`/`.pdf` link to a listed file of that
 * kind opens it (html reader, PDF viewer). The desktop keeps `.md`-only note links.
 */
export function resolveReaderLink(
  href: string,
  fromPath: string | null,
  files: readonly { path: string; kind?: string }[]
): { path: string; kind: FileKind } | null {
  const withKind = files.map((f) => ({ path: f.path, kind: kindOf(f.kind, f.path) }));
  const md = resolveNoteLink(href, fromPath, withKind.filter((f) => f.kind === 'md').map((f) => f.path));
  if (md) return { path: md, kind: 'md' };
  const target = noteLinkTarget(href, fromPath);
  if (!target) return null;
  const want: FileKind | null = /\.html?$/i.test(target) ? 'html' : /\.pdf$/i.test(target) ? 'pdf' : null;
  if (!want) return null;
  const found = findPath(target, withKind.filter((f) => f.kind === want).map((f) => f.path));
  return found ? { path: found, kind: want } : null;
}
