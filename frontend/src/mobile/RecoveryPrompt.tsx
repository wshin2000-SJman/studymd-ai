import { useState } from 'react';
import { useT } from '../i18n/useT.ts';
import { getLang } from '../i18n/index.ts';
import { createNote, getErrorStatus, saveNote } from '../api/client.ts';
import { DraftRecoveryModal } from '../components/DraftRecoveryModal.tsx';
import { draftKey, restoreIntoNote, saveAsNewNote } from '../utils/drafts.ts';
import {
  phoneJournal,
  phoneSaveQueue,
  postponedDrafts,
  readNoteForDraft,
  recoveryQueue,
  useRecoveryItems,
} from './noteStore.ts';
import { ConfirmSheet } from './Sheets.tsx';
import { useBackLayer } from './backLayers.ts';

function noteNameOf(path: string): string {
  return (path.split('/').pop() || path).replace(/\.md$/i, '');
}

/**
 * "저장하지 못한 글" prompt for the first waiting draft (same rules as the desktop: restore only
 * onto the version it was typed on, save as a new note, discard after asking, or later).
 * `onRestored(path)`: a note now holds new text (restored or created).
 */
export default function RecoveryPrompt({
  onRestored,
  notify,
}: {
  onRestored: (path: string, created: boolean) => void;
  notify: (text: string) => void;
}) {
  const m = useT();
  const items = useRecoveryItems();
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const item = items[0];
  // Back = "later" (asked again when the note is opened), not leaving the screen under it.
  useBackLayer(() => {
    if (busy || !item) return;
    postponedDrafts.add(draftKey(item.draft.rootId, item.draft.path));
    recoveryQueue.finish(item);
  }, Boolean(item));
  if (!item) return null;
  const { draft } = item;

  const restore = async () => {
    setBusy(true);
    try {
      const result = await restoreIntoNote({
        draft,
        readNote: readNoteForDraft,
        // In the save queue, so it never runs between another save's steps. The reason makes
        // the server keep the replaced text as an earlier version first.
        save: async (text, baseHash) => {
          await phoneSaveQueue.enqueue(() => saveNote(draft.path, text, { baseHash, rootId: draft.rootId, reason: 'recover' }));
        },
        isConflict: (err) => getErrorStatus(err) === 409,
        isMissing: (err) => getErrorStatus(err) === 404,
      });
      if (result === 'restored') {
        await phoneJournal.remove(draft.rootId, draft.path, item.texts);
        recoveryQueue.finish(item);
        onRestored(draft.path, false);
        notify(m.draftRestored(noteNameOf(draft.path)));
        return;
      }
      const disk = result === 'missing' ? null : await readNoteForDraft(draft.path).catch(() => item.disk);
      recoveryQueue.replace(item, { ...item, disk, changed: true });
    } catch (err) {
      notify(m.draftActionFailed((err as Error).message || m.unknownError));
    } finally {
      setBusy(false);
    }
  };

  const saveAsNew = async () => {
    setBusy(true);
    try {
      const created = await saveAsNewNote({
        path: draft.path,
        text: draft.text,
        lang: getLang(),
        create: (name, text) => createNote(name, text, draft.rootId),
        isTaken: (err) => getErrorStatus(err) === 409,
      });
      await phoneJournal.remove(draft.rootId, draft.path, item.texts);
      recoveryQueue.finish(item);
      onRestored(created.path, true);
      notify(m.draftSavedAsNew(created.path));
    } catch (err) {
      notify(m.draftActionFailed((err as Error).message || m.unknownError));
    } finally {
      setBusy(false);
    }
  };

  const discard = async () => {
    setBusy(true);
    try {
      await phoneJournal.remove(draft.rootId, draft.path, item.texts);
      recoveryQueue.finish(item);
    } finally {
      setBusy(false);
      setConfirmDiscard(false);
    }
  };

  return (
    <>
      <DraftRecoveryModal
        mode="recover"
        noteName={noteNameOf(draft.path)}
        savedAt={draft.savedAt}
        draftText={draft.text}
        diskText={item.disk?.text ?? null}
        changed={item.changed}
        more={items.length - 1}
        busy={busy}
        onRestore={() => void restore()}
        onSaveAsNew={() => void saveAsNew()}
        onDiscard={() => setConfirmDiscard(true)}
        onLater={() => {
          postponedDrafts.add(draftKey(draft.rootId, draft.path));
          recoveryQueue.finish(item);
        }}
      />
      {confirmDiscard ? (
        <div className="mtl-sheet__layer">
          <ConfirmSheet
            title={m.draftDiscardConfirm}
            confirmLabel={m.draftDiscard}
            danger
            busy={busy}
            onConfirm={() => void discard()}
            onCancel={() => setConfirmDiscard(false)}
          />
        </div>
      ) : null}
    </>
  );
}
