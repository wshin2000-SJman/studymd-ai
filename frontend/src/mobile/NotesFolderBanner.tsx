import { t } from '../i18n/index.ts';
import { getErrorBody } from '../api/client.ts';
import { notesFolderProblem } from '../utils/noteSafety.ts';
import type { NotesFolderStatus } from '../types.ts';

/** The message for a 503 from `/api/notes` (null when the body names no problem). */
export function folderErrorMessage(err: unknown): string | null {
  const body = getErrorBody(err) as { notes_folder?: NotesFolderStatus } | undefined;
  const p = notesFolderProblem(body?.notes_folder);
  if (!p) return null;
  const m = t();
  if (p.status === 'missing') return m.notesFolderMissing(p.path);
  if (p.status === 'unreadable') return m.notesFolderUnreadable(p.path);
  return m.notesFolderFallback(p.configured ?? '', p.path);
}

export default function NotesFolderBanner({ text }: { text: string }) {
  return (
    <div className="mtl-mobile__notice" role="status" data-testid="folder-banner">
      {text}
    </div>
  );
}
