import { useEffect, useState, type ReactNode } from 'react';
import { useT } from '../i18n/useT.ts';
import {
  addReview,
  createFolder,
  createNote,
  deleteFolder,
  deleteNote,
  getReview,
  listDrafts,
  localToday,
  removeReview,
  renameNote,
} from '../api/client.ts';
import { useBackLayer } from './backLayers.ts';
import type { FileKind } from './FileRow.tsx';
import type { Screen } from './nav.ts';
import { baseName, moveTarget, nameForEdit, parentFolder, renameTarget } from './fileOps.ts';
import { phoneJournal, phoneSaveQueue } from './noteStore.ts';
import FolderPicker from './FolderPicker.tsx';
import { ConfirmSheet, NameSheet } from './Sheets.tsx';

export type FileChange =
  | { kind: 'renamed'; from: string; to: string }
  | { kind: 'deleted'; path: string }
  | { kind: 'created'; path: string }
  | { kind: 'review'; path: string; starred: boolean };

/** A file row's menu, or a folder's ('' = the top folder: only "new note" and "new folder"). */
export type SheetTarget = { type: 'file'; path: string; kind: FileKind } | { type: 'folder'; path: string };

type Step = 'menu' | 'new-note' | 'new-folder' | 'rename' | 'move' | 'delete';

interface Props {
  target: SheetTarget;
  onClose: () => void;
  /** Something changed on disk: refresh lists and update open screens. */
  onChanged: (change: FileChange) => void;
  go: (s: Screen) => void;
  notify: (text: string) => void;
  /** More menu items shown first (the reader's "earlier versions" and "info"). */
  extra?: ReactNode;
  /** The "add to / remove from review" item (off in the reader, which has its own ☆ button). */
  reviewItem?: boolean;
}

/**
 * Bottom sheet for one file or folder: new note / new folder (in a folder), rename, move
 * (FolderPicker), and delete to the trash (asked first). Every change goes through the phone
 * save queue, so it never runs between the steps of a save.
 */
export default function FileActionSheet({ target, onClose, onChanged, go, notify, extra, reviewItem = true }: Props) {
  const m = useT();
  const [step, setStep] = useState<Step>('menu');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isFile = target.type === 'file';
  // Back closes the menu; the name / folder / confirm sheets of later steps take it over.
  useBackLayer(busy ? () => {} : onClose, step === 'menu');

  /** Is this file in the review list? null = not known (yet). */
  const [inReview, setInReview] = useState<boolean | null>(null);
  const reviewPath = isFile && reviewItem ? target.path : null;
  useEffect(() => {
    if (!reviewPath) return;
    let alive = true;
    getReview(localToday())
      .then((r) => alive && setInReview(r.all.some((i) => i.path === reviewPath)))
      .catch(() => alive && setInReview(null));
    return () => {
      alive = false;
    };
  }, [reviewPath]);

  const toggleReview = async () => {
    if (!reviewPath || inReview === null) return;
    setBusy(true);
    setError(null);
    try {
      if (inReview) await removeReview(reviewPath);
      else await addReview(reviewPath, localToday());
      onChanged({ kind: 'review', path: reviewPath, starred: !inReview });
      onClose();
    } catch (err) {
      setError(m.readerReviewFailed((err as Error).message || m.unknownError));
    } finally {
      setBusy(false);
    }
  };
  const name = isFile ? baseName(target.path) : target.path.split('/').pop() || m.fileMoveRoot;

  const run = async (job: () => Promise<void>, fail: (msg: string) => string) => {
    setBusy(true);
    setError(null);
    try {
      await phoneSaveQueue.enqueue(job);
      onClose();
    } catch (err) {
      setError(fail((err as Error).message || m.unknownError));
    } finally {
      setBusy(false);
    }
  };

  const inFolder = (n: string) => (target.path && !isFile ? `${target.path}/${n}` : n);

  const newNote = (n: string) =>
    run(async () => {
      const created = await createNote(inFolder(n));
      onChanged({ kind: 'created', path: created.path });
      notify(m.noteCreated(created.name));
      go({ kind: 'edit', path: created.path });
    }, m.createFailed);

  const newFolder = (n: string) =>
    run(async () => {
      const made = await createFolder(inFolder(n));
      onChanged({ kind: 'created', path: made.path });
      notify(m.folderCreated(made.path));
    }, m.folderCreateFailed);

  /** Rename or move a file; a kept unsaved text of a note follows it. */
  const moveFile = (to: string, moved: boolean) =>
    run(async () => {
      if (target.type !== 'file') return;
      const from = target.path;
      if (to === from) return;
      const res = (await renameNote(from, to)) as { path: string };
      if (target.kind === 'md') {
        const listed = await listDrafts().catch(() => null);
        if (listed) void phoneJournal.rename(listed.rootId, from, res.path);
      }
      onChanged({ kind: 'renamed', from, to: res.path });
      notify(moved ? m.fileMoved(baseName(res.path)) : m.fileRenamed(baseName(res.path)));
    }, moved ? m.moveFailed : m.renameFailed);

  const remove = () =>
    run(async () => {
      const res = isFile ? await deleteNote(target.path) : await deleteFolder(target.path, true);
      onChanged({ kind: 'deleted', path: target.path });
      notify(isFile ? m.fileDeletedToTrash : res?.moved_to_trash ? m.mobileFolderDeletedToTrash(target.path) : m.folderDeleted(target.path));
    }, m.deleteFailed);

  if (step === 'new-note' || step === 'new-folder') {
    return (
      <NameSheet
        title={step === 'new-note' ? m.fileNewNoteTitle : m.fileNewFolderTitle}
        busy={busy}
        error={error}
        onSubmit={(n) => void (step === 'new-note' ? newNote(n) : newFolder(n))}
        onCancel={onClose}
      />
    );
  }
  if (step === 'rename' && target.type === 'file') {
    return (
      <NameSheet
        title={m.fileRenameTitle}
        initial={nameForEdit(target.path, target.kind)}
        busy={busy}
        error={error}
        onSubmit={(n) => void moveFile(renameTarget(target.path, target.kind, n), false)}
        onCancel={onClose}
      />
    );
  }
  if (step === 'move' && target.type === 'file') {
    return (
      <>
        <FolderPicker
          current={parentFolder(target.path)}
          busy={busy}
          onPick={(folder) => void moveFile(moveTarget(target.path, folder), true)}
          onCancel={onClose}
        />
        {error ? (
          <div className="mtl-mobile__notice mtl-sheet__toast" role="alert">
            {error}
          </div>
        ) : null}
      </>
    );
  }
  if (step === 'delete') {
    return (
      <ConfirmSheet
        title={isFile ? m.fileDeleteConfirm(name) : m.folderDeleteConfirmPhone(name)}
        body={error ?? undefined}
        confirmLabel={m.fileDelete}
        danger
        busy={busy}
        onConfirm={() => void remove()}
        onCancel={onClose}
      />
    );
  }

  const item = (label: string, next: Step, testId: string) => (
    <button
      type="button"
      className="mtl-mobile__btn mtl-mobile__btn--wide mtl-sheet__item"
      onClick={() => {
        setError(null);
        setStep(next);
      }}
      data-testid={testId}
    >
      {label}
    </button>
  );

  return (
    <div className="mtl-sheet__backdrop" onClick={onClose} data-testid="file-sheet">
      <div className="mtl-sheet" role="dialog" aria-label={m.mobileActions} onClick={(e) => e.stopPropagation()}>
        <p className="mtl-sheet__title">{name}</p>
        {extra}
        {error && step === 'menu' ? <p className="mtl-sheet__error">{error}</p> : null}
        {!isFile ? (
          <>
            {item(m.fileNewNote, 'new-note', 'action-new-note')}
            {item(m.fileNewFolder, 'new-folder', 'action-new-folder')}
            {target.path ? item(m.fileDeleteFolder, 'delete', 'action-delete') : null}
          </>
        ) : (
          <>
            {reviewPath ? (
              <button
                type="button"
                className="mtl-mobile__btn mtl-mobile__btn--wide mtl-sheet__item"
                disabled={busy || inReview === null}
                onClick={() => void toggleReview()}
                data-testid="action-review"
                data-in-review={inReview === null ? undefined : inReview ? '1' : '0'}
              >
                {inReview ? m.sheetReviewRemove : m.sheetReviewAdd}
              </button>
            ) : null}
            {item(m.fileRename, 'rename', 'action-rename')}
            {item(m.fileMove, 'move', 'action-move')}
            {item(m.fileDelete, 'delete', 'action-delete')}
          </>
        )}
        <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide" onClick={onClose}>
          {m.mobileClose}
        </button>
      </div>
    </div>
  );
}
