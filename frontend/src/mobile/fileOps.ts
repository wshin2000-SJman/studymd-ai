/** Pure helpers for the phone file actions. */
import type { TrashRestored } from '../api/client.ts';
import type { FileKind } from './FileRow.tsx';
import type { Screen } from './nav.ts';

export function parentFolder(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

const EXT: Record<FileKind, RegExp> = { md: /\.md$/i, html: /\.html?$/i, pdf: /\.pdf$/i };

/** The name shown in the rename field: the file name without its extension. */
export function nameForEdit(path: string, kind: FileKind): string {
  return baseName(path).replace(EXT[kind], '');
}

/**
 * What to send as `new_name` for a rename in place: same folder; html and pdf keep their own
 * extension when the user leaves it out (the server only renames to the same kind). A note
 * name goes as typed (the server adds `.md`).
 */
export function renameTarget(path: string, kind: FileKind, newName: string): string {
  const parent = parentFolder(path);
  let name = newName;
  if (kind !== 'md' && !EXT[kind].test(name)) name += EXT[kind].exec(path)?.[0] ?? (kind === 'pdf' ? '.pdf' : '.html');
  return parent ? `${parent}/${name}` : name;
}

/** Moving keeps the file name: `folder/basename` ('' = the top folder). */
export function moveTarget(path: string, folder: string): string {
  return folder ? `${folder}/${baseName(path)}` : baseName(path);
}

/** Where to go after a trash restore, by `file_kind` (older servers: by `kind`). */
export function restoredScreen(res: TrashRestored): Screen {
  const fk = res.file_kind ?? (res.kind === 'folder' ? 'folder' : 'md');
  if (fk === 'folder') return { kind: 'library', folder: res.path };
  return { kind: 'reader', path: res.path, fileKind: fk };
}
