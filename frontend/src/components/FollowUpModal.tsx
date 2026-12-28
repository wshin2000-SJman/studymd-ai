import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Sparkles,
  Send,
  CornerDownRight,
  BookmarkPlus,
  Quote,
  Loader2,
  Check,
} from 'lucide-react';
import { RichMarkdown } from './RichMarkdown';
import { streamFollowUp } from '../api/client';
import { useWebSearchSwitch } from '../utils/useWebSearchSwitch';
import type { AppSettings, InsertMode } from '../types';
import { t } from '../i18n/index.ts';
import { useT } from '../i18n/useT.ts';

interface FollowUpModalProps {
  selectedText: string;
  surroundingContext: string;
  noteTitle: string;
  activeModel: string;
  settings: AppSettings;
  settingsLoaded: boolean;
  /** Whether "put it at the drop spot" is offered (without a marker it means the end of the note). */
  offerDropSpot: boolean;
  /** Whether the note has a real marker line when the dialog opens: only then is the drop spot
   *  the starting insert mode (otherwise "below the passage", as before the drop pin). */
  hasRealDropSpot: boolean;
  onToast: (msg: string) => void;
  onClose: () => void;
  onApply: (question: string, answer: string, mode: InsertMode) => void;
  /** Called once the dialog is on screen, and again whenever an answer appears or goes. */
  onShownState?: (state: { hasAnswer: boolean }) => void;
}

/** True when another open modal dialog is drawn above `self` (higher z-index, or same and later in the page). */
function anotherModalAbove(self: HTMLElement | null): boolean {
  if (!self) return false;
  const zOf = (el: Element) => {
    const z = parseInt(window.getComputedStyle(el).zIndex, 10);
    return Number.isNaN(z) ? 0 : z;
  };
  const myZ = zOf(self);
  for (const el of Array.from(document.querySelectorAll('[aria-modal="true"]'))) {
    if (el === self || el.contains(self) || self.contains(el)) continue;
    const z = zOf(el);
    if (z > myZ) return true;
    if (z === myZ && self.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) return true;
  }
  return false;
}

export const FollowUpModal: React.FC<FollowUpModalProps> = ({
  selectedText,
  surroundingContext,
  noteTitle,
  activeModel,
  settings,
  settingsLoaded,
  offerDropSpot,
  hasRealDropSpot,
  onToast,
  onClose,
  onApply,
  onShownState,
}) => {
  const tr = useT();
  const quickPrompts = [tr.followUpQuick1, tr.followUpQuick2, tr.followUpQuick3, tr.followUpQuick4];
  const [question, setQuestion] = useState(() => t().followUpDefaultQuestion);
  const [chosenMode, setInsertMode] = useState<InsertMode>(() =>
    offerDropSpot && hasRealDropSpot ? 'drop_spot' : 'below_details'
  );
  // When the option is not offered, fall back to the normal default.
  const insertMode: InsertMode = chosenMode === 'drop_spot' && !offerDropSpot ? 'below_details' : chosenMode;
  const [answer, setAnswer] = useState('');
  /** The question the current answer belongs to (the input may have been edited since). */
  const [askedQuestion, setAskedQuestion] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusLine, setStatusLine] = useState<string | null>(null);
  const webSearch = useWebSearchSwitch(settings, activeModel, onToast, settingsLoaded);
  const abortRef = useRef<AbortController | null>(null);
  const pendingDeltaRef = useRef('');
  const rafRef = useRef<number | null>(null);

  const flushDelta = () => {
    rafRef.current = null;
    const chunk = pendingDeltaRef.current;
    if (!chunk) return;
    pendingDeltaRef.current = '';
    setAnswer((prev) => prev + chunk);
  };

  const handleAsk = async (customQuestion?: string) => {
    const q = (customQuestion ?? question).trim();
    if (!q || isStreaming) return;
    setQuestion(q);
    setAskedQuestion(q);
    setAnswer('');
    setError(null);
    setStatusLine(null);
    setIsStreaming(true);
    pendingDeltaRef.current = '';

    const controller = new AbortController();
    abortRef.current = controller;

    await streamFollowUp(
      {
        selected_text: selectedText,
        surrounding_context: surroundingContext,
        question: q,
        note_title: noteTitle,
        // 'drop_spot' also sends 'below': the server knows only footnote/below.
        insert_mode: insertMode === 'footnote' ? 'footnote' : 'below',
        web_search: webSearch.on,
      },
      {
        onStatus: (message) => {
          if (abortRef.current !== controller || controller.signal.aborted) return;
          setStatusLine(message);
        },
        onDelta: (chunk) => {
          setStatusLine(null);
          pendingDeltaRef.current += chunk;
          if (rafRef.current === null) {
            rafRef.current = requestAnimationFrame(flushDelta);
          }
        },
        onDone: () => {
          setStatusLine(null);
          if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
          }
          flushDelta();
          setIsStreaming(false);
        },
        onError: (err) => {
          setStatusLine(null);
          if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
          }
          flushDelta();
          setError(err);
          setIsStreaming(false);
        },
      },
      controller.signal
    );
  };

  const handleClose = () => {
    const hasAnswer = (answer + pendingDeltaRef.current).trim() !== '';
    if (hasAnswer && !window.confirm(tr.followUpDiscardConfirm)) return;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    abortRef.current?.abort();
    onClose();
  };
  const handleCloseRef = useRef(handleClose);
  handleCloseRef.current = handleClose;

  // Escape closes the dialog (ignored while the Korean IME is composing)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        // A dialog on top of this one (e.g. the save conflict) owns Escape.
        if (anotherModalAbove(rootRef.current)) return;
        e.preventDefault();
        handleCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Lets the app tell "never opened" from "crashed while open" (and whether an answer is lost).
  const hasAnswerNow = answer.trim() !== '' || isStreaming;
  useEffect(() => {
    onShownState?.({ hasAnswer: hasAnswerNow });
  }, [hasAnswerNow, onShownState]);

  // Stop a running answer if the dialog goes away
  useEffect(() => () => abortRef.current?.abort(), []);

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              {tr.followUpTitle}
            </h2>
            <span className="rounded-sm bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400">
              {activeModel}
            </span>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* Selected snippet */}
          <div className="rounded-lg border border-indigo-500/30 bg-indigo-950/30 p-3">
            <div className="mb-1 text-[11px] font-medium text-indigo-300">
              {tr.followUpSelected}
            </div>
            <p className="max-h-24 overflow-y-auto whitespace-pre-wrap text-sm text-slate-200">
              “{selectedText}”
            </p>
          </div>

          {/* Insert mode selector */}
          <div>
            <label className="mb-2 block text-xs font-medium text-slate-300">
              {tr.followUpInsertHow}
            </label>
            <div className={`grid grid-cols-1 gap-2 ${offerDropSpot ? 'sm:grid-cols-2' : 'sm:grid-cols-3'}`}>
              {offerDropSpot && (
                <button
                  type="button"
                  onClick={() => setInsertMode('drop_spot')}
                  className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition ${
                    insertMode === 'drop_spot'
                      ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                      : 'border-slate-700 bg-slate-950/50 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  <CornerDownRight className="h-4 w-4 shrink-0" />
                  <div>
                    <div className="font-medium">{tr.followUpDropSpotTitle}</div>
                    <div className="text-[10px] opacity-75">{tr.followUpDropSpotSub}</div>
                  </div>
                </button>
              )}
              <button
                type="button"
                onClick={() => setInsertMode('below_details')}
                className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition ${
                  insertMode === 'below_details'
                    ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                    : 'border-slate-700 bg-slate-950/50 text-slate-400 hover:border-slate-600'
                }`}
              >
                <CornerDownRight className="h-4 w-4 shrink-0" />
                <div>
                  <div className="font-medium">{tr.followUpDetailsTitle}</div>
                  <div className="text-[10px] opacity-75">{tr.followUpDetailsSub}</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setInsertMode('below_callout')}
                className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition ${
                  insertMode === 'below_callout'
                    ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                    : 'border-slate-700 bg-slate-950/50 text-slate-400 hover:border-slate-600'
                }`}
              >
                <Quote className="h-4 w-4 shrink-0" />
                <div>
                  <div className="font-medium">{tr.followUpCalloutTitle}</div>
                  <div className="text-[10px] opacity-75">{tr.followUpCalloutSub}</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setInsertMode('footnote')}
                className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition ${
                  insertMode === 'footnote'
                    ? 'border-indigo-500 bg-indigo-600/20 text-indigo-200'
                    : 'border-slate-700 bg-slate-950/50 text-slate-400 hover:border-slate-600'
                }`}
              >
                <BookmarkPlus className="h-4 w-4 shrink-0" />
                <div>
                  <div className="font-medium">{tr.followUpFootnoteTitle}</div>
                  <div className="text-[10px] opacity-75">{tr.followUpFootnoteSub}</div>
                </div>
              </button>
            </div>
          </div>

          {/* Web search switch */}
          <button
            type="button"
            role="switch"
            aria-checked={webSearch.on}
            onClick={webSearch.toggle}
            title={webSearch.blockReason ?? tr.webSearchTitle}
            className={`flex items-center gap-2 text-[11px] ${
              webSearch.unsupported ? 'text-slate-600' : 'text-slate-400'
            }`}
          >
            <span
              className={`relative h-3.5 w-6 rounded-full transition ${
                webSearch.on ? 'bg-indigo-500' : 'bg-slate-700'
              } ${webSearch.unsupported ? 'opacity-50' : ''}`}
            >
              <span
                className={`absolute top-0.5 h-2.5 w-2.5 rounded-full bg-white transition-all ${
                  webSearch.on ? 'left-3' : 'left-0.5'
                }`}
              />
            </span>
            <span>{tr.webSearchLabel}</span>
          </button>

          {/* Quick prompts */}
          <div className="flex flex-wrap gap-1.5">
            {quickPrompts.map((qp) => (
              <button
                key={qp}
                type="button"
                onClick={() => handleAsk(qp)}
                disabled={isStreaming}
                className="rounded-full border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-indigo-500 hover:text-indigo-200 disabled:opacity-50"
              >
                {qp}
              </button>
            ))}
          </div>

          {/* Question input */}
          <div className="flex gap-2">
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleAsk();
                }
              }}
              placeholder={tr.followUpPlaceholder}
              className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-hidden"
            />
            <button
              type="button"
              onClick={() => handleAsk()}
              disabled={isStreaming || !question.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
            >
              {isStreaming ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" />
              )}
              {tr.followUpAsk}
            </button>
          </div>

          {statusLine && <p className="text-[10px] text-slate-500">{statusLine}</p>}

          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          {/* Answer preview */}
          {(answer || isStreaming) && (
            <div className="rounded-lg border border-slate-700 bg-slate-950/70 p-4">
              <div className="mb-2 flex items-center justify-between text-[11px] text-slate-400">
                <span>{tr.followUpPreview}</span>
                {isStreaming && (
                  <span className="inline-flex items-center gap-1 text-indigo-400">
                    <Loader2 className="h-3 w-3 animate-spin" /> {tr.generating}
                  </span>
                )}
              </div>
              <div className="prose prose-invert prose-sm max-w-none">
                <RichMarkdown content={answer || tr.followUpGenerating} />
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-slate-800 bg-slate-900/90 px-5 py-3">
          <button
            type="button"
            onClick={handleClose}
            className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            {tr.cancel}
          </button>
          <button
            type="button"
            disabled={!answer.trim() || isStreaming}
            onClick={() => onApply(askedQuestion, answer, insertMode)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-40"
          >
            <Check className="h-3.5 w-3.5" />
            {insertMode === 'drop_spot'
              ? tr.followUpApplyDropSpot
              : insertMode === 'footnote'
                ? tr.followUpApplyFootnote
                : tr.followUpApplyBelow}
          </button>
        </div>
      </div>
    </div>
  );
};
