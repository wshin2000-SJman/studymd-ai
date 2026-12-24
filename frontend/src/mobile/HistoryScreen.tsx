import { useCallback, useEffect, useState } from 'react';
import { useT } from '../i18n/useT.ts';
import { getNote, listHistory, restoreHistoryVersion } from '../api/client.ts';
import type { HistoryVersion } from '../types.ts';
import { formatSize, formatVersionTime } from '../components/HistoryModal.tsx';
import { phoneSaveQueue } from './noteStore.ts';
import { ConfirmSheet } from './Sheets.tsx';

/**
 * Earlier versions of a note: a list with "Restore" (asked first). No diff view on the phone.
 * The server keeps the current text as an earlier version before restoring, and `base_hash`
 * refuses the restore if the note changed after we read it.
 */
export default function HistoryScreen({ path, notify }: { path: string; notify: (text: string) => void }) {
  const m = useT();
  const [versions, setVersions] = useState<HistoryVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<HistoryVersion | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setError(null);
    listHistory(path)
      .then(setVersions)
      .catch((err) => setError(m.historyLoadFailed((err as Error).message || m.unknownError)));
  }, [m, path]);
  useEffect(load, [load]);

  const restore = async (v: HistoryVersion) => {
    setBusy(true);
    const time = formatVersionTime(v.time);
    try {
      await phoneSaveQueue.enqueue(async () => {
        const note = await getNote(path);
        await restoreHistoryVersion(path, v.id, { baseHash: note.hash, rootId: note.root_id });
      });
      notify(m.historyRestored(time));
      load();
    } catch (err) {
      notify(m.historyRestoreFailed((err as Error).message || m.unknownError));
    } finally {
      setBusy(false);
      setAsk(null);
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
  if (!versions) return <p>{m.historyLoading}</p>;
  return (
    <div>
      {versions.length === 0 ? (
        <p data-testid="history-empty">{m.historyEmpty}</p>
      ) : (
        <ul className="mtl-list" data-testid="history-list">
          {versions.map((v, i) => (
            <li key={v.id} className="mtl-row" data-testid="history-row">
              <div className="mtl-row__main">
                <span className="mtl-row__text">
                  <span className="mtl-row__title">{formatVersionTime(v.time)}</span>
                  <span className="mtl-row__sub">
                    {formatSize(v.size)}
                    {i === 0 ? ` · ${m.historyNewest}` : ''}
                  </span>
                </span>
              </div>
              <button type="button" className="mtl-mobile__btn" disabled={busy} onClick={() => setAsk(v)} data-testid="history-restore">
                {m.mobileHistoryRestore}
              </button>
            </li>
          ))}
        </ul>
      )}
      {ask ? (
        <ConfirmSheet
          title={m.historyRestoreConfirm(formatVersionTime(ask.time))}
          confirmLabel={m.historyRestore}
          busy={busy}
          onConfirm={() => void restore(ask)}
          onCancel={() => setAsk(null)}
        />
      ) : null}
    </div>
  );
}
