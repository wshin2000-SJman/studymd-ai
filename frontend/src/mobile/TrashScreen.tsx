import { useCallback, useEffect, useState } from 'react';
import { useT } from '../i18n/useT.ts';
import { listTrash, restoreTrashItem } from '../api/client.ts';
import type { TrashItem } from '../types.ts';
import { canRestore } from '../utils/trashItems.ts';
import { formatVersionTime } from '../components/HistoryModal.tsx';
import type { Screen } from './nav.ts';
import { baseName, restoredScreen } from './fileOps.ts';
import { phoneSaveQueue } from './noteStore.ts';

/**
 * The trash: what the app deleted, newest first, with "Restore". A restore never overwrites
 * (the server picks a free name) and opens what came back, routed by `file_kind`.
 * Deleting for good stays on the computer.
 */
export default function TrashScreen({ go, notify }: { go: (s: Screen) => void; notify: (text: string) => void }) {
  const m = useT();
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    listTrash()
      .then((list) => setItems([...list].sort((a, b) => b.deleted_at.localeCompare(a.deleted_at))))
      .catch((err) => setError(m.mobileLoadFailed((err as Error).message)));
  }, [m]);
  useEffect(load, [load]);

  const restore = async (item: TrashItem) => {
    setBusy(item.id);
    try {
      const res = await phoneSaveQueue.enqueue(() => restoreTrashItem(item.id));
      notify(res.renamed ? m.trashRestoredRenamed(res.path) : m.trashRestored(res.path));
      load();
      go(restoredScreen(res));
    } catch (err) {
      notify(m.trashActionFailed((err as Error).message || m.unknownError));
    } finally {
      setBusy(null);
    }
  };

  if (error) {
    return (
      <div>
        <p>{error}</p>
        <button type="button" className="mtl-mobile__btn" onClick={load}>
          {m.mobileRetry}
        </button>
      </div>
    );
  }
  if (!items) return <p>{m.mobileLoading}</p>;
  if (items.length === 0) return <p data-testid="trash-empty">{m.trashEmptyList}</p>;
  return (
    <div>
      <p className="mtl-sheet__hint">{m.mobileTrashIntro}</p>
      <ul className="mtl-list" data-testid="trash-list">
        {items.map((item) => (
          <li key={item.id} className="mtl-row" data-testid="trash-row" data-path={item.original_path}>
            <div className="mtl-row__main">
              <span className="mtl-row__icon" aria-hidden>
                {item.kind === 'folder' ? '📁' : '📄'}
              </span>
              <span className="mtl-row__text">
                <span className="mtl-row__title">{baseName(item.original_path) || item.id}</span>
                <span className="mtl-row__sub">
                  {item.kind === 'outside'
                    ? m.trashOutside
                    : item.kind === 'file'
                      ? m.trashForeignFile
                      : m.trashDeletedAt(formatVersionTime(item.deleted_at))}
                </span>
              </span>
            </div>
            {canRestore(item) ? (
              <button
                type="button"
                className="mtl-mobile__btn"
                disabled={busy !== null}
                onClick={() => void restore(item)}
                data-testid="trash-restore"
              >
                {m.trashRestore}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
