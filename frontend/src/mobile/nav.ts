export type Screen =
  | { kind: 'library'; folder?: string }
  /** `fromReview`: opened from the review card; the reader shows the rating bar. */
  | { kind: 'reader'; path: string; fileKind: 'md' | 'html' | 'pdf'; fromReview?: boolean }
  | { kind: 'edit'; path: string }
  | { kind: 'search' }
  | { kind: 'settings' }
  | { kind: 'trash' }
  | { kind: 'history'; path: string };

export const ROOT: Screen[] = [{ kind: 'library' }];

export function push(stack: Screen[], s: Screen): Screen[] {
  return [...stack, s];
}

export function replaceTop(stack: Screen[], s: Screen): Screen[] {
  return stack.length === 0 ? [s] : [...stack.slice(0, -1), s];
}

/** One step back. `handled` is false only at the library root (the shell then leaves the app). */
export function back(stack: Screen[]): { stack: Screen[]; handled: boolean } {
  const top = stack[stack.length - 1];
  if (!top) return { stack: ROOT, handled: false };
  if (stack.length > 1) return { stack: stack.slice(0, -1), handled: true };
  if (top.kind === 'library' && top.folder) {
    const i = top.folder.lastIndexOf('/');
    const parent = i < 0 ? undefined : top.folder.slice(0, i);
    return { stack: [parent ? { kind: 'library', folder: parent } : { kind: 'library' }], handled: true };
  }
  if (top.kind === 'library') return { stack, handled: false };
  return { stack: ROOT, handled: true };
}

/** `path` is `base` itself or inside the folder `base`. */
function under(path: string, base: string): boolean {
  return path === base || path.startsWith(base + '/');
}

function moved(path: string, from: string, to: string): string {
  return under(path, from) ? to + path.slice(from.length) : path;
}

/** A file or folder was renamed or moved: screens showing it (or something inside it) follow. */
export function renameInStack(stack: Screen[], from: string, to: string): Screen[] {
  return stack.map((s) => {
    if (s.kind === 'library') return s.folder && under(s.folder, from) ? { ...s, folder: moved(s.folder, from, to) } : s;
    if ('path' in s && under(s.path, from)) return { ...s, path: moved(s.path, from, to) };
    return s;
  });
}

/** A file or folder was deleted: screens showing it (or something inside it) are dropped. */
export function dropFromStack(stack: Screen[], path: string): Screen[] {
  const kept = stack.filter((s) => {
    if (s.kind === 'library') return !(s.folder && under(s.folder, path));
    if ('path' in s) return !under(s.path, path);
    return true;
  });
  return kept.length > 0 ? kept : ROOT;
}
