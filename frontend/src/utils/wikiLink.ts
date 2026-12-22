import type { NoteLinks } from '../types.ts';

/**
 * The only place that decides which note a `[[...]]` means. The server only lists raw targets.
 * Rules: case-insensitive, Unicode NFC on both sides, a trailing `.md` and a `#heading` ignored.
 * A target with `/` (or starting with `/`) is a path from the notes root; a bare name picks the note with that file name,
 * same folder as the current note first, then the fewest folder levels, then path order.
 * Every function returns paths exactly as given in `notePaths`.
 */

export interface Backlink {
  path: string;
  line: number;
  snippet: string;
}

export interface LinkGraph {
  nodes: string[];
  edges: [number, number][];
}

/** `[[target#heading|shown]]` inside → the target without the heading, and the text to show. */
export function parseWikiTarget(raw: string): { target: string; shown: string } {
  const bar = raw.indexOf('|');
  const left = (bar === -1 ? raw : raw.slice(0, bar)).trim();
  const alias = bar === -1 ? '' : raw.slice(bar + 1).trim();
  return { target: left.split('#')[0].trim(), shown: alias || left };
}

/** Lower-case NFC key of a target: without `#heading`, leading `/` or trailing `.md`; `\` read as `/`. */
function keyOf(target: string): string {
  return pathKey(target.split('#')[0]);
}

/** The same key for a note path (a `#` in a file name is kept). */
function pathKey(s: string): string {
  return s
    .trim()
    .normalize('NFC')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\.md$/i, '')
    .toLowerCase();
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

interface Resolver {
  byPath: Map<string, string>;
  byName: Map<string, string[]>;
}

const resolvers = new WeakMap<readonly string[], Resolver>();

function resolverFor(notePaths: readonly string[]): Resolver {
  let r = resolvers.get(notePaths);
  if (r) return r;
  r = { byPath: new Map(), byName: new Map() };
  for (const p of notePaths) {
    const key = pathKey(p);
    if (!r.byPath.has(key)) r.byPath.set(key, p);
    const name = key.slice(key.lastIndexOf('/') + 1);
    const list = r.byName.get(name);
    if (list) list.push(p);
    else r.byName.set(name, [p]);
  }
  resolvers.set(notePaths, r);
  return r;
}

const depth = (p: string) => p.split('/').length;

export function resolveWikiTarget(target: string, fromPath: string | null, notePaths: readonly string[]): string | null {
  const key = keyOf(target);
  if (!key) return null;
  const r = resolverFor(notePaths);
  // A folder in the target, or a leading "/" (the notes root), means a path.
  if (key.includes('/') || /^\s*[/\\]/.test(target)) return r.byPath.get(key) ?? null;
  const found = r.byName.get(key);
  if (!found) return null;
  if (found.length === 1) return found[0];
  const here = fromPath === null ? null : pathKey(dirOf(fromPath));
  return [...found].sort((a, b) => {
    const sa = here !== null && pathKey(dirOf(a)) === here ? 0 : 1;
    const sb = here !== null && pathKey(dirOf(b)) === here ? 0 : 1;
    return sa - sb || depth(a) - depth(b) || a.localeCompare(b);
  })[0];
}

/** Where a link to a missing note creates it (without `.md`): the given path, else the current note's folder. */
export function newNotePathFor(target: string, fromPath: string | null): string {
  const raw = target.split('#')[0].trim().replace(/\\/g, '/');
  const t = raw.replace(/^\/+/, '').replace(/\.md$/i, '');
  if (t.includes('/') || raw.startsWith('/')) return t;
  const dir = fromPath === null ? '' : dirOf(fromPath);
  return dir ? `${dir}/${t}` : t;
}

/** Notes that link to `path`: one entry per (note, line), the note itself left out, sorted by path then line. */
export function backlinksFor(path: string, all: readonly NoteLinks[], notePaths: readonly string[]): Backlink[] {
  const out: Backlink[] = [];
  for (const note of all) {
    if (note.path === path) continue;
    const lines = new Set<number>();
    for (const l of note.links) {
      if (lines.has(l.line)) continue;
      if (resolveWikiTarget(l.target, note.path, notePaths) === path) {
        lines.add(l.line);
        out.push({ path: note.path, line: l.line, snippet: l.snippet });
      }
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
}

/** How many different notes are in a backlinks list (the list has one row per line). */
export function backlinkNoteCount(list: readonly Backlink[]): number {
  return new Set(list.map((b) => b.path)).size;
}

/** Same notes and same links give the same key, so a refetch with nothing new keeps the drawn layout. */
export function graphKey(graph: LinkGraph): string {
  return `${graph.nodes.join('\n')}\u0000${graph.edges.map(([a, b]) => `${a},${b}`).join(' ')}`;
}

/** Every note is a node; edges are undirected and deduplicated, without self links or missing targets. */
export function buildLinkGraph(all: readonly NoteLinks[], notePaths: readonly string[]): LinkGraph {
  const index = new Map<string, number>();
  notePaths.forEach((p, i) => index.set(p, i));
  const seen = new Set<string>();
  const edges: [number, number][] = [];
  for (const note of all) {
    const from = index.get(note.path);
    if (from === undefined) continue;
    for (const l of note.links) {
      const target = resolveWikiTarget(l.target, note.path, notePaths);
      const to = target === null ? undefined : index.get(target);
      if (to === undefined || to === from) continue;
      const a = Math.min(from, to);
      const b = Math.max(from, to);
      const k = `${a},${b}`;
      if (seen.has(k)) continue;
      seen.add(k);
      edges.push([a, b]);
    }
  }
  return { nodes: [...notePaths], edges };
}

/** At most `max` nodes: the most linked first, then by path; edges re-indexed to the kept nodes. */
export function limitGraph(graph: LinkGraph, max: number): LinkGraph & { total: number } {
  const total = graph.nodes.length;
  if (total <= max) return { nodes: graph.nodes, edges: graph.edges, total };
  const degree = new Array<number>(total).fill(0);
  for (const [a, b] of graph.edges) {
    degree[a]++;
    degree[b]++;
  }
  const keep = graph.nodes
    .map((_, i) => i)
    .sort((a, b) => degree[b] - degree[a] || graph.nodes[a].localeCompare(graph.nodes[b]))
    .slice(0, max);
  const remap = new Map<number, number>();
  keep.forEach((old, i) => remap.set(old, i));
  const edges: [number, number][] = [];
  for (const [a, b] of graph.edges) {
    const na = remap.get(a);
    const nb = remap.get(b);
    if (na !== undefined && nb !== undefined) edges.push([Math.min(na, nb), Math.max(na, nb)]);
  }
  return { nodes: keep.map((i) => graph.nodes[i]), edges, total };
}
