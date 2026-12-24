import React, { useCallback, useEffect, useState } from 'react';
import { FileText, Folder, Globe, RotateCcw, Trash2, X } from 'lucide-react';
import { isHtmlPath } from '../utils/htmlView';
import { deleteTrashItem, emptyTrash, listTrash, restoreTrashItem } from '../api/client';
import type { TrashItem } from '../types';
import { useT } from '../i18n/useT.ts';
import { t } from '../i18n/index.ts';
import { formatSize, formatVersionTime } from './HistoryModal';
import { canDelete, canRestore, emptyableIds } from '../utils/trashItems';

interface TrashModalProps {
  /** After a restore: refresh the library and (for a note) open it. */
  /** `fileKind` is the server's `file_kind` (md, html, pdf or folder); route by it. */
  onRestored: (path: string, kind: 'note' | 'folder', fileKind?: 'md' | 'html' | 'pdf' | 'folder') => void;
  onNotify: (message: string) => void;
  onClose: () => void;
}

/** The Trash view: deleted notes and folders with their original paths; restore, delete, empty. */
export const TrashModal: React.FC<TrashModalProps> = ({ onRestored, onNotify, onClose }) => {
  const tr = useT();
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [busy, onClose]);

  const reload = useCallback(async () => {
    setError(null);
    try {
      setItems(await listTrash());
    } catch (err) {
      setError((err as Error).message || t().unknownError);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const run = async (job: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await job();
    } catch (err) {
      onNotify(t().trashActionFailed((err as Error).message || t().unknownError));
    } finally {
      setBusy(false);
      void reload();
    }
  };

  const nameOf = (item: TrashItem) => item.original_path.split('/').pop() || item.original_path;

  const handleRestore = (item: TrashItem) =>
    run(async () => {
      const res = await restoreTrashItem(item.id);
      onNotify(res.renamed ? t().trashRestoredRenamed(res.path) : t().trashRestored(res.path));
      onRestored(res.path, res.kind, res.file_kind);
    });

  const handleDelete = (item: TrashItem) => {
    if (!window.confirm(t().trashDeleteForeverConfirm(nameOf(item)))) return;
    void run(async () => {
      await deleteTrashItem(item.id);
      onNotify(t().trashDeleted);
    });
  };

  const handleEmpty = () => {
    // Exactly what the user sees: anything trashed after the list loaded stays. Items made
    // outside the app can't be deleted here.
    const ids = emptyableIds(items ?? []);
    if (!ids.length) return;
    if (!window.confirm(t().trashEmptyConfirm(ids.length))) return;
    void run(async () => {
      await emptyTrash(ids);
      onNotify(t().trashEmptied);
    });
  };

  return (
    <div
      onClick={() => !busy && onClose()}
      role="dialog"
      aria-modal="true"
      aria-label={tr.trashTitle}
      data-testid="trash-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-slate-800 px-4 py-3">
          <Trash2 className="h-4 w-4 text-indigo-300" />
          <h2 className="flex-1 text-sm font-semibold text-slate-100">{tr.trashTitle}</h2>
          <button
            type="button"
            data-testid="trash-empty"
            onClick={handleEmpty}
            disabled={busy || emptyableIds(items ?? []).length === 0}
            className="rounded-md border border-rose-500/50 px-2 py-1 text-[11px] text-rose-500 hover:bg-rose-500/10 disabled:opacity-40"
          >
            {tr.trashEmpty}
          </button>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            title={tr.historyClose}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="border-b border-slate-800 px-4 py-2 text-[11px] text-slate-400">{tr.trashIntro}</p>
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {error && <li className="p-4 text-xs text-rose-400">{tr.trashActionFailed(error)}</li>}
          {!error && items === null && <li className="p-4 text-xs text-slate-400">{tr.historyLoading}</li>}
          {items?.length === 0 && <li className="p-4 text-xs text-slate-400">{tr.trashEmptyList}</li>}
          {items?.map((item) => (
            <li
              key={item.id}
              data-testid="trash-item"
              className="flex items-center gap-3 border-b border-slate-800/70 px-4 py-2.5 text-xs"
            >
              {item.kind === 'folder' ? (
                <Folder className="h-4 w-4 shrink-0 text-amber-300" />
              ) : isHtmlPath(item.original_path) ? (
                <Globe className="h-4 w-4 shrink-0 text-slate-400" />
              ) : (
                <FileText className="h-4 w-4 shrink-0 text-slate-400" />
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-slate-200" title={item.original_path}>
                  {item.original_path}
                </div>
                <div className="truncate text-[10px] text-slate-500">
                  {tr.trashDeletedAt(formatVersionTime(item.deleted_at))}
                  {' · '}
                  {item.kind === 'outside'
                    ? tr.trashOutside
                    : item.kind === 'folder'
                      ? tr.trashFolderBadge(item.size)
                      : formatSize(item.size)}
                  {item.kind === 'file'
                    ? ` · ${tr.trashForeignFile}`
                    : item.kind !== 'outside' && !item.known_path && ` · ${tr.trashUnknownPath}`}
                </div>
              </div>
              {canRestore(item) && (
                <button
                  type="button"
                  data-testid="trash-restore"
                  onClick={() => void handleRestore(item)}
                  disabled={busy}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-indigo-600 px-2 py-1 text-[11px] text-white hover:bg-indigo-500 disabled:opacity-40"
                >
                  <RotateCcw className="h-3 w-3" />
                  {tr.trashRestore}
                </button>
              )}
              {canDelete(item) && (
                <button
                  type="button"
                  onClick={() => handleDelete(item)}
                  disabled={busy}
                  className="shrink-0 rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:border-rose-500/50 hover:text-rose-300 disabled:opacity-40"
                >
                  {tr.trashDeleteForever}
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
};
