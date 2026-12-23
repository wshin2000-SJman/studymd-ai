import React, { useEffect, useMemo, useState } from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import { getHistoryVersion, listHistory } from '../api/client';
import type { HistoryVersion } from '../types';
import { collapseSame, lineDiff } from '../utils/lineDiff';
import { useT } from '../i18n/useT.ts';
import { getLang, t } from '../i18n/index.ts';

interface HistoryModalProps {
  notePath: string;
  noteName: string;
  /** The note's text now (the diff compares a version against it). */
  currentText: string;
  readOnly: boolean;
  /** Restores the version (asks first, keeps the current text first). True when it did. */
  onRestore: (id: string, timeLabel: string) => Promise<boolean>;
  onClose: () => void;
}

export function formatVersionTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(getLang() === 'ko' ? 'ko-KR' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** "Previous versions" of the open note: list, read-only preview with a line diff, restore. */
export const HistoryModal: React.FC<HistoryModalProps> = ({
  notePath,
  noteName,
  currentText,
  readOnly,
  onRestore,
  onClose,
}) => {
  const tr = useT();
  const [versions, setVersions] = useState<HistoryVersion[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [tab, setTab] = useState<'changes' | 'text'>('changes');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [busy, onClose]);

  const reload = React.useCallback(() => {
    setListError(null);
    listHistory(notePath)
      .then((v) => {
        setVersions(v);
        setSelected((cur) => (cur && v.some((x) => x.id === cur) ? cur : v[0]?.id ?? null));
      })
      .catch((err: Error) => setListError(err.message || t().unknownError));
  }, [notePath]);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    if (!selected) return;
    let alive = true;
    setText(null);
    setTextError(null);
    getHistoryVersion(notePath, selected)
      .then((v) => alive && setText(v.content))
      .catch((err: Error) => alive && setTextError(err.message || t().unknownError));
    return () => {
      alive = false;
    };
  }, [notePath, selected]);

  const diff = useMemo(() => (text === null ? undefined : lineDiff(text, currentText)), [text, currentText]);
  const items = useMemo(() => (diff ? collapseSame(diff.lines, 3) : []), [diff]);
  const selectedVersion = versions?.find((v) => v.id === selected) ?? null;

  const handleRestore = async () => {
    if (!selectedVersion || busy) return;
    const label = formatVersionTime(selectedVersion.time);
    setBusy(true);
    try {
      const done = await onRestore(selectedVersion.id, label);
      if (done) reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      onClick={() => !busy && onClose()}
      role="dialog"
      aria-modal="true"
      aria-label={tr.historyTitle(noteName)}
      data-testid="history-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[85vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-slate-800 px-4 py-3">
          <History className="h-4 w-4 text-indigo-300" />
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">{tr.historyTitle(noteName)}</h2>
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
        <p className="border-b border-slate-800 px-4 py-2 text-[11px] text-slate-400">{tr.historyIntro}</p>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <ul className="max-h-40 shrink-0 overflow-y-auto border-b border-slate-800 md:max-h-none md:w-60 md:border-b-0 md:border-r">
            {listError && <li className="p-3 text-xs text-rose-400">{tr.historyLoadFailed(listError)}</li>}
            {!listError && versions === null && <li className="p-3 text-xs text-slate-400">{tr.historyLoading}</li>}
            {versions?.length === 0 && <li className="p-3 text-xs text-slate-400">{tr.historyEmpty}</li>}
            {versions?.map((v, i) => (
              <li key={v.id}>
                <button
                  type="button"
                  data-testid="history-item"
                  onClick={() => setSelected(v.id)}
                  className={`flex w-full flex-col items-start px-3 py-2 text-left text-xs hover:bg-slate-800 ${
                    v.id === selected ? 'bg-indigo-500/15 text-indigo-200' : 'text-slate-300'
                  }`}
                >
                  <span>
                    {formatVersionTime(v.time)}
                    {i === 0 && <span className="ml-1 text-[10px] text-slate-500">({tr.historyNewest})</span>}
                  </span>
                  <span className="text-[10px] text-slate-500">{formatSize(v.size)}</span>
                </button>
              </li>
            ))}
          </ul>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {!selectedVersion ? (
              versions && versions.length > 0 ? (
                <p className="p-4 text-xs text-slate-400">{tr.historyPick}</p>
              ) : null
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 px-3 py-2">
                  <div className="flex rounded-lg border border-slate-800 bg-slate-950 p-0.5">
                    {(['changes', 'text'] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setTab(k)}
                        className={`rounded-md px-2 py-1 text-[11px] ${
                          tab === k ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {k === 'changes' ? tr.historyTabChanges : tr.historyTabText}
                      </button>
                    ))}
                  </div>
                  <div className="flex-1" />
                  <button
                    type="button"
                    data-testid="history-restore"
                    onClick={() => void handleRestore()}
                    disabled={busy || readOnly || text === null}
                    title={readOnly ? tr.historyReadOnly : undefined}
                    className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {tr.historyRestore}
                  </button>
                </div>
                <div className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[12px] leading-5">
                  {textError && <p className="text-rose-400">{tr.historyLoadFailed(textError)}</p>}
                  {!textError && text === null && <p className="text-slate-400">{tr.historyLoading}</p>}
                  {text !== null && tab === 'text' && (
                    <pre data-testid="history-text" className="whitespace-pre-wrap break-words text-slate-200">{text}</pre>
                  )}
                  {text !== null && tab === 'changes' && diff === null && (
                    <p className="text-amber-300">{tr.historyTooBig}</p>
                  )}
                  {text !== null && tab === 'changes' && diff && (
                    <div data-testid="history-diff">
                      {diff.added === 0 && diff.removed === 0 ? (
                        <p className="text-slate-400">{tr.historyNoChanges}</p>
                      ) : (
                        <p className="mb-2 font-sans text-[11px] text-slate-500">{tr.historyDiffLegend}</p>
                      )}
                      {diff.added + diff.removed > 0 &&
                        items.map((it, i) =>
                          it.kind === 'skip' ? (
                            <div key={i} className="select-none py-0.5 text-center font-sans text-[10px] text-slate-500">
                              {tr.historySkipped(it.count)}
                            </div>
                          ) : (
                            <div
                              key={i}
                              className={`whitespace-pre-wrap break-words px-1 ${
                                it.kind === 'del'
                                  ? 'bg-rose-500/20 text-slate-100'
                                  : it.kind === 'add'
                                    ? 'bg-emerald-500/20 text-slate-100'
                                    : 'text-slate-400'
                              }`}
                            >
                              <span
                                className={`mr-2 select-none font-bold ${
                                  it.kind === 'del' ? 'text-rose-500' : it.kind === 'add' ? 'text-emerald-500' : 'text-slate-500'
                                }`}
                              >
                                {it.kind === 'del' ? '-' : it.kind === 'add' ? '+' : ' '}
                              </span>
                              {it.text || ' '}
                            </div>
                          )
                        )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
