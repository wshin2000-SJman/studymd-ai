import { autocompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import type { Extension } from '@codemirror/state';

export interface WikiCompletionOption {
  /** File name without `.md`. */
  label: string;
  /** Folder ('' for the notes root). */
  detail: string;
  /** What goes between `[[` and `]]`: the name, or a path when another note has the same name. */
  apply: string;
}

const MAX_OPTIONS = 50;

const fold = (s: string) => s.normalize('NFC').toLowerCase();

function splitPath(path: string): { dir: string; name: string } {
  const i = path.lastIndexOf('/');
  return { dir: i === -1 ? '' : path.slice(0, i), name: path.slice(i + 1).replace(/\.md$/i, '') };
}

/**
 * Notes offered after `[[`: names containing `query` (case-insensitive), the current note left out,
 * same-folder notes first, then by name. A name shared by several notes is inserted with its folder
 * (`/name` for the root), so it resolves to the note picked (see utils/wikiLink.ts).
 */
export function wikiCompletionOptions(
  query: string,
  notePaths: readonly string[],
  fromPath: string | null
): WikiCompletionOption[] {
  const q = fold(query);
  const counts = new Map<string, number>();
  for (const p of notePaths) {
    const key = fold(splitPath(p).name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const here = fromPath === null ? null : splitPath(fromPath).dir;
  return notePaths
    .filter((p) => p !== fromPath)
    .map((p) => ({ path: p, ...splitPath(p) }))
    .filter((x) => fold(x.name).includes(q))
    .sort(
      (a, b) =>
        (a.dir === here ? 0 : 1) - (b.dir === here ? 0 : 1) ||
        a.name.localeCompare(b.name) ||
        a.path.localeCompare(b.path)
    )
    .slice(0, MAX_OPTIONS)
    .map((x) => ({
      label: x.name,
      detail: x.dir,
      apply: (counts.get(fold(x.name)) ?? 0) > 1 ? `${x.dir}/${x.name}` : x.name,
    }));
}

/** `[[` autocomplete; `get` is read on every keystroke, so the note list needs no reconfigure. */
export function wikiLinkCompletion(get: () => { notePaths: readonly string[]; fromPath: string | null }): Extension {
  const source = (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/\[\[[^[\]\n|#]*$/);
    if (!m) return null;
    const { notePaths, fromPath } = get();
    const from = m.from + 2;
    const query = m.text.slice(2);
    const closed = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2) === ']]';
    const options = wikiCompletionOptions(query, notePaths, fromPath).map((o) => ({
      label: o.label,
      detail: o.detail,
      apply: closed ? o.apply : `${o.apply}]]`,
      type: 'text',
    }));
    return { from, to: ctx.pos, options, filter: false };
  };
  return autocompletion({ override: [source], icons: false });
}
