import React, { useMemo } from 'react';
import { collapseSame, lineDiff } from '../utils/lineDiff';
import { useT } from '../i18n/useT.ts';
import { formatVersionTime } from './HistoryModal';

/** Lines of the difference shown at most (the dialog is a check, not an editor). */
const MAX_SHOWN = 200;
const PREVIEW_CHARS = 2000;

interface DraftRecoveryModalProps {
  /** 'recover': a kept draft found on start or when opening a note. 'gone': a save got 404. */
  mode: 'recover' | 'gone';
  noteName: string;
  /** When the draft was kept (ms since the epoch); only for 'recover'. */
  savedAt?: number;
  draftText: string;
  /** The note on disk now; null when it no longer exists. */
  diskText: string | null;
  /** The note changed after the draft was typed: "Restore" is not offered. */
  changed: boolean;
  /** How many more drafts wait after this one. */
  more: number;
  busy: boolean;
  onRestore: () => void;
  onSaveAsNew: () => void;
  onDiscard: () => void;
  onLater: () => void;
}

/** "There is unsaved text": restore into the note, save as a new note, or discard. */
export const DraftRecoveryModal: React.FC<DraftRecoveryModalProps> = ({
  mode,
  noteName,
  savedAt,
  draftText,
  diskText,
  changed,
  more,
  busy,
  onRestore,
  onSaveAsNew,
  onDiscard,
  onLater,
}) => {
  const tr = useT();
  const diff = useMemo(
    () => (mode === 'recover' && diskText !== null ? lineDiff(diskText, draftText) : null),
    [mode, diskText, draftText]
  );
  const items = useMemo(() => (diff ? collapseSame(diff.lines, 2).slice(0, MAX_SHOWN) : []), [diff]);
  const canRestore = mode === 'recover' && diskText !== null && !changed;
  const time = savedAt ? formatVersionTime(new Date(savedAt).toISOString()) : '';

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-testid={mode === 'recover' ? 'draft-recovery' : 'note-gone'}
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl border border-amber-500/40 bg-slate-900 p-5 shadow-2xl">
        <h2 className="mb-2 text-sm font-semibold text-amber-300">
          {mode === 'recover' ? tr.draftTitle : tr.noteGoneTitle}
        </h2>
        <p className="mb-2 text-xs leading-relaxed text-slate-300">
          {mode === 'recover' ? tr.draftBody(noteName, time) : tr.noteGoneBody(noteName)}
        </p>
        {mode === 'recover' && diskText === null && (
          <p className="mb-2 text-xs leading-relaxed text-amber-200">{tr.draftBodyMissing}</p>
        )}
        {mode === 'recover' && diskText !== null && changed && (
          <p data-testid="draft-changed" className="mb-2 text-xs leading-relaxed text-amber-200">{tr.draftBodyChanged}</p>
        )}
        {mode === 'recover' && (
          <div className="mb-3 min-h-0 flex-1 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono text-[12px] leading-5">
            {diff ? (
              <div data-testid="draft-diff">
                <p className="mb-1 font-sans text-[11px] text-slate-500">{tr.draftDiffLegend}</p>
                {items.map((item, i) =>
                  item.kind === 'skip' ? (
                    <div key={i} className="select-none py-0.5 text-center font-sans text-[10px] text-slate-500">
                      {tr.historySkipped(item.count)}
                    </div>
                  ) : (
                    <div
                      key={i}
                      className={`whitespace-pre-wrap break-words px-1 ${
                        item.kind === 'add'
                          ? 'bg-emerald-900/40 text-emerald-200'
                          : item.kind === 'del'
                            ? 'bg-rose-900/40 text-rose-200'
                            : 'text-slate-400'
                      }`}
                    >
                      {item.kind === 'add' ? '+ ' : item.kind === 'del' ? '- ' : '  '}
                      {item.text}
                    </div>
                  )
                )}
              </div>
            ) : (
              <div>
                <p className="mb-1 font-sans text-[11px] text-slate-500">{tr.draftPreviewTitle}</p>
                <pre data-testid="draft-preview" className="whitespace-pre-wrap break-words text-slate-200">
                  {draftText.slice(0, PREVIEW_CHARS)}
                  {draftText.length > PREVIEW_CHARS ? '…' : ''}
                </pre>
              </div>
            )}
          </div>
        )}
        {more > 0 && <p className="mb-2 text-[11px] text-slate-500">{tr.draftMore(more)}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {mode === 'recover' && (
            <button
              type="button"
              disabled={busy}
              onClick={onDiscard}
              data-testid="draft-discard"
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-400 hover:bg-slate-800 disabled:opacity-40"
            >
              {tr.draftDiscard}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={onLater}
            data-testid="draft-later"
            title={mode === 'recover' ? tr.draftLaterTitle : undefined}
            className="rounded-lg border border-slate-600 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40"
          >
            {mode === 'recover' ? tr.draftLater : tr.noteGoneLater}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onSaveAsNew}
            data-testid="draft-save-new"
            className="rounded-lg border border-emerald-600 bg-emerald-900/40 px-3 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-900 disabled:opacity-40"
          >
            {tr.draftSaveAsNew}
          </button>
          {canRestore && (
            <button
              type="button"
              disabled={busy}
              onClick={onRestore}
              data-testid="draft-restore"
              className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
            >
              {tr.draftRestore}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
