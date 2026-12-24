/**
 * Ordinary Markdown links to other notes (`[x](other.md)`, `[x](../folder/note)`): opened inside
 * the app, not in a new browser tab (a new tab has no session token of its own).
 * `[[wiki links]]` have their own rules in `wikiLink.ts`.
 */

/** A link that leaves the app: any scheme (`https:`, `mailto:`, …) or a `//host` address. */
export function isExternalHref(href: string): boolean {
  const h = href.trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith('//');
}

/** A link to somewhere in the notes: not external, not only `#anchor`, not empty. */
export function isNoteHref(href: string | undefined | null): href is string {
  if (!href) return false;
  const h = href.trim();
  return h !== '' && !h.startsWith('#') && !h.startsWith('?') && !isExternalHref(h);
}

const keyOf = (p: string) => p.normalize('NFC').toLowerCase();

/**
 * The notes-folder path `href` points to, seen from the note at `fromPath` (a leading `/` means
 * the notes root): `#part` and `?query` dropped, `%20` decoded, `.md` added when there is no
 * extension. Null if it leaves the notes folder or is empty. Does not check that a file exists.
 */
export function noteLinkTarget(href: string, fromPath: string | null): string | null {
  let raw = href.trim().split('#')[0].split('?')[0];
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // keep as written
  }
  raw = raw.replace(/\\/g, '/');
  if (!raw) return null;
  const fromRoot = raw.startsWith('/');
  const base = fromRoot || !fromPath ? [] : fromPath.split('/').slice(0, -1);
  const parts = [...base];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null; // outside the notes folder
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  if (parts.length === 0) return null;
  let path = parts.join('/');
  const last = parts[parts.length - 1];
  if (!/\.[^./]+$/.test(last)) path += '.md';
  return path;
}

/** `path` itself if listed, else the listed path equal to it ignoring case and NFC. */
export function findPath(path: string, paths: readonly string[]): string | null {
  if (paths.includes(path)) return path;
  const key = keyOf(path);
  return paths.find((p) => keyOf(p) === key) ?? null;
}

/**
 * The note `href` points to, seen from the note at `fromPath` (see `noteLinkTarget`).
 * Exact match first, then case- and NFC-insensitive. Null if it leaves the notes or no note matches.
 */
export function resolveNoteLink(href: string, fromPath: string | null, notePaths: readonly string[]): string | null {
  const path = noteLinkTarget(href, fromPath);
  if (!path) return null;
  if (!/\.md$/i.test(path)) return null; // not a note (an image, a PDF, …)
  return findPath(path, notePaths);
}
