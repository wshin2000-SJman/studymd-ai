import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Send,
  FilePlus2,
  Copy,
  Check,
  Trash2,
  StopCircle,
  BookOpen,
  Settings2,
  Scissors,
} from 'lucide-react';
import { RichMarkdown } from './RichMarkdown';
import { ErrorBoundary } from './ErrorBoundary';
import { streamChat } from '../api/client';
import { selectionToMarkdown } from '../utils/selectionSource';
import { clipSource } from '../utils/clipRange';
import { collectClipUnits, type ClipUnit } from '../utils/clipUnits';
import { useWebSearchSwitch } from '../utils/useWebSearchSwitch';
import { INCLUDE_NOTE_KEY, loadIncludeNote } from '../utils/chatPrefs';
import type { AppSettings, ChatMessage } from '../types';
import { dateLocale, t } from '../i18n/index.ts';
import { useT } from '../i18n/useT.ts';
import {
  chatToPersist,
  loadChatHistory,
  reportChatSave,
  saveChatHistory,
  type OwnedChat,
} from '../utils/chatStore';

interface ChatPanelProps {
  activeModel: string;
  settings: AppSettings;
  settingsLoaded: boolean;
  onToast: (msg: string) => void;
  notePath: string | null;
  /** Changes only when a different note is opened (rename/move keep it). */
  noteSessionKey: number;
  noteTitle: string;
  /** The open note's latest text, read only when a question is sent. */
  getNoteContent: () => string;
  /** Inserts at the drop spot (or note end); false when no note is open. */
  onAppendToNote: (markdownSnippet: string) => boolean;
  /** Whether the open note has a drop spot; read only when "Clip part" starts. */
  getHasDropSpot: () => boolean;
  onOpenSettings: () => void;
}

/** "Clip part" picking state for one answer (unit indexes; end may sit above start). */
interface ClipState {
  msgId: string;
  start: number | null;
  end: number | null;
  hover: number | null;
  atSpot: boolean;
}


/** Messages worth sending back to the AI: no empty answers, no error notices. */
function historyForRequest(messages: ChatMessage[]): { role: 'user' | 'assistant'; content: string }[] {
  return messages
    .filter((m) => !m.isError && (m.role === 'user' || m.content.trim() !== ''))
    .map((m) => ({ role: m.role, content: m.content }));
}

/** Button rows under an answer: opaque so text never shows through, stuck to the list bottom while the answer is on screen. */
const STICKY_ROW =
  'sticky bottom-0 z-10 mt-1.5 flex w-full items-center gap-1.5 bg-slate-950 pb-1 pt-1.5 shadow-[0_-6px_6px_-4px_rgba(2,6,23,0.9)]';

interface ClipHandlers {
  start: (id: string) => void;
  pick: (id: string, index: number) => void;
  hover: (id: string, index: number | null) => void;
  put: (snippet: string) => void;
  cancel: () => void;
}

interface ChatMessageItemProps {
  message: ChatMessage;
  showThinking: boolean;
  /** This answer is still being written. */
  isStreaming: boolean;
  isCopied: boolean;
  isAdded: boolean;
  /** Picking state, only for the answer being picked (null for all others). */
  clip: ClipState | null;
  clipHandlers: ClipHandlers;
  onAddWhole: (id: string, content: string) => void;
  onCopy: (id: string, content: string) => void;
}

/** Index of the pickable unit an event happened in, if any. */
function unitIndexOf(target: EventTarget | null, root: HTMLElement | null): number | null {
  if (!(target instanceof Element) || !root) return null;
  const unit = target.closest('[data-clip-unit]');
  if (!unit || !root.contains(unit)) return null;
  const n = Number(unit.getAttribute('data-clip-unit'));
  return Number.isInteger(n) ? n : null;
}

/** The painted range: a finished pick, or start-to-hover while choosing the end. */
function clipRange(clip: ClipState): [number, number] | null {
  if (clip.start === null) return null;
  const other = clip.end ?? clip.hover;
  if (other === null) return null;
  return [Math.min(clip.start, other), Math.max(clip.start, other)];
}

const ChatMessageItem: React.FC<ChatMessageItemProps> = React.memo(
  ({ message, showThinking, isStreaming, isCopied, isAdded, clip, clipHandlers, onAddWhole, onCopy }) => {
    const tr = useT();
    const bodyRef = useRef<HTMLDivElement | null>(null);
    const unitsRef = useRef<ClipUnit[]>([]);
    /** Index of each unit's nearest enclosing unit (-1 for none). */
    const parentsRef = useRef<number[]>([]);
    const picking = clip !== null;

    // Mode on: mark every pickable unit (index, focus, role, label, pin column position).
    useLayoutEffect(() => {
      const root = bodyRef.current;
      if (!picking || !root) return;
      root.setAttribute('data-clip-mode', '');
      const units = collectClipUnits(root);
      unitsRef.current = units;
      const left = root.getBoundingClientRect().left;
      units.forEach(({ el }, i) => {
        el.setAttribute('data-clip-unit', String(i));
        el.setAttribute('tabindex', '0');
        el.setAttribute('role', 'button');
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        el.setAttribute('aria-label', `${tr.clipUnitLabel(i + 1)}: ${text}`);
        el.style.setProperty('--clip-x', `${Math.round(left - el.getBoundingClientRect().left)}px`);
      });
      parentsRef.current = units.map(({ el }) => {
        const host = el.parentElement?.closest('[data-clip-unit]');
        return host && root.contains(host) ? Number(host.getAttribute('data-clip-unit')) : -1;
      });
      // Tab moves from unit to unit: links and buttons inside units step aside while picking.
      const muted: { el: HTMLElement; prev: string | null }[] = [];
      root
        .querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary, [tabindex]')
        .forEach((el) => {
          if (el.hasAttribute('data-clip-unit')) return;
          muted.push({ el, prev: el.getAttribute('tabindex') });
          el.setAttribute('tabindex', '-1');
        });
      return () => {
        for (const { el, prev } of muted) {
          if (prev === null) el.removeAttribute('tabindex');
          else el.setAttribute('tabindex', prev);
        }
        parentsRef.current = [];
        root.removeAttribute('data-clip-mode');
        for (const { el } of units) {
          for (const name of ['data-clip-unit', 'tabindex', 'role', 'aria-label', 'data-clip', 'data-clip-tag']) {
            el.removeAttribute(name);
          }
          el.style.removeProperty('--clip-x');
        }
        unitsRef.current = [];
      };
    }, [picking, message.content, tr]);

    // Paint the current pick: in/out, and the start/end tags.
    useLayoutEffect(() => {
      if (!clip) return;
      const units = unitsRef.current;
      const range = clipRange(clip);
      const inRange = (i: number) => range !== null && i >= range[0] && i <= range[1];
      // Units holding a picked sub-unit: not dimmed (opacity would dim the picked part too).
      const holdsPick = new Set<number>();
      if (range) {
        const parents = parentsRef.current;
        for (let j = range[0]; j <= range[1]; j++) {
          for (let p = parents[j] ?? -1; p >= 0 && !holdsPick.has(p); p = parents[p] ?? -1) holdsPick.add(p);
        }
      }
      units.forEach(({ el }, i) => {
        if (!range) el.removeAttribute('data-clip');
        else if (inRange(i)) el.setAttribute('data-clip', 'in');
        else if (holdsPick.has(i)) el.removeAttribute('data-clip');
        else el.setAttribute('data-clip', 'out');
        const first = range ? i === range[0] : i === clip.start;
        const last = clip.end !== null && range !== null && i === range[1];
        // Both on one unit: stacked on two lines so the tag stays inside the gutter.
        const tag = [first ? tr.clipStartTag : '', last ? tr.clipEndTag : ''].filter(Boolean).join('\n');
        if (tag) el.setAttribute('data-clip-tag', tag);
        else el.removeAttribute('data-clip-tag');
      });
    }, [clip, message.content, tr]);

    const clipCount = clip && clip.start !== null && clip.end !== null ? Math.abs(clip.end - clip.start) + 1 : 0;
    const putClip = () => {
      if (!clip || clip.start === null || clip.end === null) return;
      const units = unitsRef.current;
      const a = units[Math.min(clip.start, clip.end)];
      const b = units[Math.max(clip.start, clip.end)];
      if (!a || !b) return;
      clipHandlers.put(clipSource(message.content, a.start, b.end));
    };

    return (
      <div
        className={`flex flex-col ${
          message.role === 'user' ? 'items-end' : 'items-start'
        }`}
      >
        <div
          data-msg-id={message.role === 'assistant' ? message.id : undefined}
          className={`max-w-[95%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed ${
            message.role === 'user'
              ? 'bg-indigo-600 text-white'
              : 'w-full border border-slate-800 bg-slate-950/90 text-slate-200'
          }`}
        >
          {message.role === 'user' ? (
            <p className="whitespace-pre-wrap">{message.content}</p>
          ) : (
            <>
            {clip && (
              <div className="mtl-clip-guide" aria-live="polite">
                {clip.start === null ? tr.clipGuideStart : clip.end === null ? tr.clipGuideEnd : tr.clipGuideDone}
              </div>
            )}
            <div
              ref={bodyRef}
              onClickCapture={
                clip
                  ? (e) => {
                      const i = unitIndexOf(e.target, bodyRef.current);
                      if (i === null) return;
                      // In picking mode a click picks: no links, copy buttons or toggles.
                      e.preventDefault();
                      e.stopPropagation();
                      clipHandlers.pick(message.id, i);
                    }
                  : undefined
              }
              onKeyDown={
                clip
                  ? (e) => {
                      if (e.key !== 'Enter' && e.key !== ' ') return;
                      if (!(e.target instanceof Element) || !e.target.hasAttribute('data-clip-unit')) return;
                      const i = unitIndexOf(e.target, bodyRef.current);
                      if (i === null) return;
                      e.preventDefault();
                      clipHandlers.pick(message.id, i);
                    }
                  : undefined
              }
              onMouseOver={
                clip && clip.start !== null && clip.end === null
                  ? (e) => clipHandlers.hover(message.id, unitIndexOf(e.target, bodyRef.current))
                  : undefined
              }
              onMouseLeave={
                clip && clip.start !== null && clip.end === null
                  ? () => clipHandlers.hover(message.id, null)
                  : undefined
              }
              className="prose prose-invert prose-xs max-w-none prose-p:my-1.5 prose-pre:bg-slate-900 prose-code:text-indigo-300">
              {/* One answer that cannot be drawn shows as plain text instead of
                  taking the whole chat panel down. */}
              <ErrorBoundary
                resetKey={message.content}
                fallback={() => <p className="whitespace-pre-wrap">{message.content}</p>}
              >
                <RichMarkdown
                  content={message.content || (showThinking ? tr.chatThinking : '')}
                  sourcePositions={Boolean(message.content)}
                />
              </ErrorBoundary>
            </div>
            </>
          )}
        </div>

        {message.role === 'assistant' && message.content && !message.isError && clip && (
          <div className={STICKY_ROW}>
            <button
              type="button"
              onClick={putClip}
              disabled={clipCount === 0}
              className="mtl-clip-put rounded-md px-2 py-1 text-[11px] font-semibold transition disabled:opacity-40"
            >
              {clip.atSpot ? tr.clipPutAtSpot : tr.clipPutAtEnd}
            </button>
            <button
              type="button"
              onClick={clipHandlers.cancel}
              className="rounded-md border border-slate-800 bg-slate-900 px-2 py-1 text-[11px] text-slate-400 transition hover:text-slate-200"
            >
              {tr.clipCancel}
            </button>
            {clipCount > 0 && (
              <span className="ml-auto text-[11px] text-slate-400">{tr.clipCount(clipCount)}</span>
            )}
          </div>
        )}

        {message.role === 'assistant' && message.content && !message.isError && !clip && (
          <div className={STICKY_ROW}>
            <button
              type="button"
              onClick={() => onAddWhole(message.id, message.content)}
              className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-300 transition hover:bg-indigo-500/20"
            >
              {isAdded ? (
                <>
                  <Check className="h-3 w-3 text-emerald-400" />
                  {tr.addedToNote}
                </>
              ) : (
                <>
                  <FilePlus2 className="h-3 w-3" />
                  {tr.addToNote}
                </>
              )}
            </button>
            {!isStreaming && (
              <button
                type="button"
                onClick={() => clipHandlers.start(message.id)}
                className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-300 transition hover:bg-indigo-500/20"
              >
                <Scissors className="h-3 w-3" />
                {tr.clipPart}
              </button>
            )}
            <button
              type="button"
              onClick={() => onCopy(message.id, message.content)}
              className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-slate-900 px-2 py-1 text-[11px] text-slate-400 transition hover:text-slate-200"
            >
              {isCopied ? (
                <>
                  <Check className="h-3 w-3 text-emerald-400" />
                  {tr.copied}
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  {tr.copy}
                </>
              )}
            </button>
          </div>
        )}
      </div>
    );
  }
);

ChatMessageItem.displayName = 'ChatMessageItem';

export const ChatPanel: React.FC<ChatPanelProps> = React.memo(
  ({
    activeModel,
    settings,
    settingsLoaded,
    onToast,
    notePath,
    noteSessionKey,
    noteTitle,
    getNoteContent,
    onAppendToNote,
    getHasDropSpot,
    onOpenSettings,
  }) => {
    const tr = useT();
    // The list always travels with the note it belongs to, so a list shown for
    // one more commit after a note switch is never saved under the new note.
    const [chat, setChat] = useState<OwnedChat>(() => ({
      path: notePath,
      session: noteSessionKey,
      messages: loadChatHistory(notePath),
    }));
    const messages = chat.messages;
    const setMessages = useCallback(
      (next: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) =>
        setChat((c) => ({
          ...c,
          messages: typeof next === 'function' ? next(c.messages) : next,
        })),
      []
    );
    const [input, setInput] = useState('');
    const [includeNoteContext, setIncludeNoteContext] = useState(loadIncludeNote);
    const [isStreaming, setIsStreaming] = useState(false);
    const webSearch = useWebSearchSwitch(settings, activeModel, onToast, settingsLoaded);
    const [statusLine, setStatusLine] = useState<string | null>(null);
    const [copiedId, setCopiedId] = useState<string | null>(null);
    const [addedId, setAddedId] = useState<string | null>(null);
    const [selectionBtn, setSelectionBtn] = useState<{
      text: string;
      x: number;
      y: number;
    } | null>(null);

    const [clip, setClip] = useState<ClipState | null>(null);
    const clipRef = useRef<ClipState | null>(clip);
    clipRef.current = clip;

    const listRef = useRef<HTMLDivElement | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const pendingDeltaRef = useRef<string>('');
    const rafIdRef = useRef<number | null>(null);
    const streamingMsgIdRef = useRef<string | null>(null);
    const loadedNotePathRef = useRef<string | null>(notePath);
    const loadedSessionRef = useRef<number>(noteSessionKey);
    const messagesRef = useRef<ChatMessage[]>(messages);
    messagesRef.current = messages;
    const onToastRef = useRef(onToast);
    onToastRef.current = onToast;

    const persist = useCallback((path: string | null, list: ChatMessage[]) => {
      reportChatSave(saveChatHistory(path, list), (msg) => onToastRef.current(msg));
    }, []);

    /** Current messages plus any streamed text not yet rendered. */
    const messagesWithPending = useCallback((): ChatMessage[] => {
      const streamingId = streamingMsgIdRef.current;
      const pending = pendingDeltaRef.current;
      if (!streamingId || !pending) return messagesRef.current;
      return messagesRef.current.map((m) =>
        m.id === streamingId ? { ...m, content: m.content + pending } : m
      );
    }, []);

    const cancelRaf = useCallback(() => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    }, []);

    const flushPendingDelta = useCallback(() => {
      cancelRaf();
      const chunk = pendingDeltaRef.current;
      const targetId = streamingMsgIdRef.current;
      if (!chunk || !targetId) return;
      pendingDeltaRef.current = '';
      const append = (list: ChatMessage[]) =>
        list.map((m) => (m.id === targetId ? { ...m, content: m.content + chunk } : m));
      // Keep the ref current before React re-renders, so a pagehide/note-switch
      // flush in between still sees this chunk.
      messagesRef.current = append(messagesRef.current);
      setMessages(append);
    }, [cancelRaf]);

    // Follow the open note: a rename/move only changes where history is stored;
    // opening another note saves this conversation (even mid-answer) and loads the other.
    useEffect(() => {
      if (loadedNotePathRef.current === notePath && loadedSessionRef.current === noteSessionKey) return;

      if (loadedSessionRef.current === noteSessionKey) {
        // Same note, new path (rename/move): history was migrated, keep streaming.
        loadedNotePathRef.current = notePath;
        setChat((c) => (c.session === noteSessionKey ? { ...c, path: notePath } : c));
        return;
      }

      // Mid-answer: keep the previous note's exchange, including the partial answer.
      // (When idle, history is already saved by the effect below.)
      if (streamingMsgIdRef.current) {
        persist(loadedNotePathRef.current, messagesWithPending());
      }
      // The floating "add selection" button and any picking belong to the previous note's chat.
      setSelectionBtn(null);
      setClip(null);

      abortRef.current?.abort();
      abortRef.current = null;
      cancelRaf();
      pendingDeltaRef.current = '';
      streamingMsgIdRef.current = null;
      setIsStreaming(false);

      loadedNotePathRef.current = notePath;
      loadedSessionRef.current = noteSessionKey;
      setChat({ path: notePath, session: noteSessionKey, messages: loadChatHistory(notePath) });
    }, [notePath, noteSessionKey, cancelRaf, persist, messagesWithPending]);

    // Persist chat history per note when idle. While an answer streams, the question
    // is saved at send time and the partial answer is flushed on pagehide/note switch,
    // so we never write to localStorage on every token.
    useEffect(() => {
      const target = chatToPersist(chat, notePath, noteSessionKey, isStreaming);
      if (target) persist(target.path, target.messages);
    }, [chat, isStreaming, notePath, noteSessionKey, persist]);

    // Closing or reloading the window mid-answer keeps the question and the partial answer.
    useEffect(() => {
      const onPageHide = () => {
        if (!streamingMsgIdRef.current) return; // idle history is already saved
        persist(loadedNotePathRef.current, messagesWithPending());
      };
      window.addEventListener('pagehide', onPageHide);
      return () => window.removeEventListener('pagehide', onPageHide);
    }, [persist, messagesWithPending]);

    // The "add selection" button disappears once its selection is gone.
    useEffect(() => {
      if (!selectionBtn) return;
      const onSelectionChange = () => {
        const sel = window.getSelection();
        const list = listRef.current;
        if (!sel || sel.isCollapsed || !list || !sel.anchorNode || !list.contains(sel.anchorNode)) {
          setSelectionBtn(null);
        }
      };
      document.addEventListener('selectionchange', onSelectionChange);
      return () => document.removeEventListener('selectionchange', onSelectionChange);
    }, [selectionBtn]);

    // Esc leaves "Clip part" picking.
    const clipping = clip !== null;
    useEffect(() => {
      if (!clipping) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        const target = e.target as Element | null;
        if (target?.closest?.('[aria-modal="true"], .cm-editor')) return;
        if (document.querySelector('[aria-modal="true"]')) return;
        setClip(null);
      };
      document.addEventListener('keydown', onKey);
      return () => document.removeEventListener('keydown', onKey);
    }, [clipping]);

    // Cleanup on unmount
    useEffect(() => {
      return () => {
        abortRef.current?.abort();
        cancelRaf();
      };
    }, [cancelRaf]);

    useEffect(() => {
      if (listRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
    }, [messages]);

    const handleSend = async () => {
      const text = input.trim();
      if (!text || isStreaming) return;

      const userMsg: ChatMessage = {
        id: `u-${Date.now()}`,
        role: 'user',
        content: text,
        timestamp: new Date().toLocaleTimeString(dateLocale(), {
          hour: '2-digit',
          minute: '2-digit',
        }),
      };
      const assistantId = `a-${Date.now() + 1}`;
      const assistantMsg: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        timestamp: new Date().toLocaleTimeString(dateLocale(), {
          hour: '2-digit',
          minute: '2-digit',
        }),
      };

      const nextHistory = [...messages, userMsg];
      setMessages([...nextHistory, assistantMsg]);
      setClip(null);
      // Save the question now: the answer may never finish (window closed, app restarted).
      persist(chat.path, nextHistory);
      setInput('');
      setIsStreaming(true);

      const controller = new AbortController();
      abortRef.current = controller;
      streamingMsgIdRef.current = assistantId;
      pendingDeltaRef.current = '';

      // Callbacks from an older (stopped) stream must not touch the new one.
      const isCurrent = () => abortRef.current === controller;

      await streamChat(
        {
          messages: historyForRequest(nextHistory),
          note_title: includeNoteContext ? noteTitle : undefined,
          note_context: includeNoteContext ? getNoteContent() : undefined,
          web_search: webSearch.on,
        },
        {
          onStatus: (message) => {
            if (!isCurrent()) return;
            setStatusLine(message);
          },
          onDelta: (chunk) => {
            if (!isCurrent()) return;
            setStatusLine(null);
            pendingDeltaRef.current += chunk;
            if (rafIdRef.current === null) {
              rafIdRef.current = requestAnimationFrame(() => {
                rafIdRef.current = null;
                flushPendingDelta();
              });
            }
          },
          onDone: () => {
            if (!isCurrent()) return;
            setStatusLine(null);
            flushPendingDelta();
            streamingMsgIdRef.current = null;
            abortRef.current = null;
            setIsStreaming(false);
          },
          onError: (err) => {
            if (!isCurrent()) return;
            setStatusLine(null);
            flushPendingDelta();
            cancelRaf();
            pendingDeltaRef.current = '';
            streamingMsgIdRef.current = null;
            setMessages((prev) => {
              const target = prev.find((m) => m.id === assistantId);
              const notice: ChatMessage = {
                id: `e-${Date.now()}`,
                role: 'assistant',
                content: t().chatErrorNotice(err),
                timestamp: target?.timestamp || '',
                isError: true,
              };
              // Keep any partial answer as a normal message, add the error as its own notice
              const kept = prev.filter((m) => m.id !== assistantId || m.content.trim() !== '');
              return [...kept, notice];
            });
            abortRef.current = null;
            setIsStreaming(false);
          },
        },
        controller.signal
      );
    };

    const handleStop = () => {
      const controller = abortRef.current;
      abortRef.current = null; // detaches the old stream's callbacks
      flushPendingDelta();
      streamingMsgIdRef.current = null;
      controller?.abort();
      setStatusLine(null);
      // Drop the empty placeholder if nothing arrived yet
      setMessages((prev) => prev.filter((m) => m.role === 'user' || m.content.trim() !== ''));
      setIsStreaming(false);
    };

    const handleCopy = useCallback(async (id: string, content: string) => {
      try {
        await navigator.clipboard.writeText(content);
        setCopiedId(id);
        setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
      } catch {
        // Ignore clipboard permission errors
      }
    }, []);

    const handleAddWhole = useCallback(
      (id: string, content: string) => {
        if (!onAppendToNote(content)) return;
        setAddedId(id);
        setTimeout(() => setAddedId((prev) => (prev === id ? null : prev)), 1500);
      },
      [onAppendToNote]
    );

    const getHasDropSpotRef = useRef(getHasDropSpot);
    getHasDropSpotRef.current = getHasDropSpot;
    const onAppendRef = useRef(onAppendToNote);
    onAppendRef.current = onAppendToNote;

    // Stable for every message, so starting/picking only re-renders the answer being picked.
    const clipHandlers = React.useMemo<ClipHandlers>(
      () => ({
        start: (id) => {
          setSelectionBtn(null);
          setClip({ msgId: id, start: null, end: null, hover: null, atSpot: getHasDropSpotRef.current() });
        },
        pick: (id, index) =>
          setClip((c) => {
            if (!c || c.msgId !== id) return c;
            // No start yet, or a finished range: this click starts over.
            if (c.start === null || c.end !== null) return { ...c, start: index, end: null, hover: null };
            return { ...c, end: index, hover: null };
          }),
        hover: (id, index) =>
          setClip((c) =>
            c && c.msgId === id && c.start !== null && c.end === null && c.hover !== index
              ? { ...c, hover: index }
              : c
          ),
        put: (snippet) => {
          // With no note open, putting shows "pick a note first" and the pick stays.
          if (onAppendRef.current(snippet)) setClip(null);
        },
        cancel: () => setClip(null),
      }),
      []
    );

    const handleChatMouseUp = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setSelectionBtn(null);
        return;
      }
      const text = sel.toString().trim();
      if (!text) {
        setSelectionBtn(null);
        return;
      }
      const container = listRef.current;
      if (!container || !sel.anchorNode || !container.contains(sel.anchorNode)) {
        setSelectionBtn(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();

      // Map the selection back to the answer's Markdown so formatting is kept
      let snippet = text;
      const startMsg = (range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as Element)
        : range.startContainer.parentElement
      )?.closest('[data-msg-id]');
      const endMsg = (range.endContainer.nodeType === Node.ELEMENT_NODE
        ? (range.endContainer as Element)
        : range.endContainer.parentElement
      )?.closest('[data-msg-id]');
      // While an answer is being picked, its drag selection offers no "Clip selection".
      const picking = clipRef.current;
      if (picking && (startMsg?.getAttribute('data-msg-id') === picking.msgId || endMsg?.getAttribute('data-msg-id') === picking.msgId)) {
        setSelectionBtn(null);
        return;
      }
      if (startMsg && startMsg === endMsg) {
        const msg = messagesRef.current.find((m) => m.id === startMsg.getAttribute('data-msg-id'));
        if (msg && msg.content) {
          try {
            snippet = selectionToMarkdown(range, startMsg, msg.content) || text;
          } catch {
            snippet = text;
          }
        }
      }

      setSelectionBtn({
        text: snippet,
        x: Math.min(window.innerWidth - 110, Math.max(110, rect.left + rect.width / 2)),
        y: Math.max(60, rect.top - 42),
      });
    };

    const lastMsgIndex = messages.length - 1;

    return (
      <aside className="flex h-full w-full flex-col border-l border-slate-800 bg-slate-900/60">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            <span className="text-xs font-semibold text-slate-100">{tr.chatTitle}</span>
            <button
              type="button"
              onClick={onOpenSettings}
              title={tr.chatChangeModelTitle}
              className="inline-flex max-w-[160px] items-center gap-1 truncate rounded-md border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-indigo-300 hover:border-indigo-500"
            >
              <Settings2 className="h-3 w-3 shrink-0" />
              <span className="truncate">{activeModel}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              setClip(null);
              setMessages([]);
            }}
            disabled={messages.length === 0 || isStreaming}
            title={tr.chatClear}
            className="rounded-sm p-1 text-slate-500 hover:bg-slate-800 hover:text-slate-300 disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Note context toggle */}
        <div className="flex items-center justify-between border-b border-slate-800/80 bg-slate-950/40 px-3.5 py-1.5 text-[11px]">
          <label className="flex cursor-pointer items-center gap-2 text-slate-400">
            <input
              type="checkbox"
              checked={includeNoteContext}
              onChange={(e) => {
                const checked = e.target.checked;
                setIncludeNoteContext(checked);
                try {
                  localStorage.setItem(INCLUDE_NOTE_KEY, checked ? '1' : '0');
                } catch {
                  // ignore storage errors
                }
              }}
              className="rounded-sm border-slate-600 bg-slate-900 text-indigo-500 focus:ring-0"
            />
            <BookOpen className="h-3.5 w-3.5 text-indigo-400" />
            <span>{tr.chatUseNote}</span>
          </label>
          <span className="text-[10px] text-slate-500">{tr.chatDragHint}</span>
        </div>

        {/* Web search switch */}
        <div className="flex items-center border-b border-slate-800/80 bg-slate-950/40 px-3.5 py-1.5 text-[11px]">
          <button
            type="button"
            role="switch"
            aria-checked={webSearch.on}
            onClick={webSearch.toggle}
            title={webSearch.blockReason ?? tr.webSearchTitle}
            className={`flex items-center gap-2 ${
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
        </div>

        {/* Messages */}
        <div
          ref={listRef}
          onMouseUp={handleChatMouseUp}
          onScroll={() => {
            if (selectionBtn) setSelectionBtn(null);
          }}
          // No bottom padding: a sticky button row sticks above the padding, and text would show under it.
          className="flex-1 space-y-4 overflow-y-auto px-3.5 pt-3.5"
        >
          {messages.length === 0 ? (
            <div className="mt-10 space-y-3 text-center">
              <p className="text-xs font-medium text-slate-300">
                {tr.chatEmptyTitle}
              </p>
              <p className="text-[11px] leading-relaxed text-slate-500">
                {tr.chatHintPre}<strong className="text-slate-300">{tr.addToNoteBracket}</strong>{tr.chatHintPost}
                <br />
                {tr.chatHint2}
              </p>
            </div>
          ) : (
            messages.map((msg, idx) => (
              <ChatMessageItem
                key={msg.id}
                message={msg}
                showThinking={isStreaming && idx === lastMsgIndex && !msg.content}
                isStreaming={isStreaming && idx === lastMsgIndex}
                isCopied={copiedId === msg.id}
                isAdded={addedId === msg.id}
                clip={clip && clip.msgId === msg.id ? clip : null}
                clipHandlers={clipHandlers}
                onAddWhole={handleAddWhole}
                onCopy={handleCopy}
              />
            ))
          )}
          {statusLine && (
            <p className="text-[10px] text-slate-500">{statusLine}</p>
          )}
          {/* The space under the last message (the list has no bottom padding, see above). */}
          <div aria-hidden="true" className="h-px" />
        </div>

        {/* Floating partial-capture button */}
        {selectionBtn && (
          <div
            style={{
              position: 'fixed',
              left: `${selectionBtn.x}px`,
              top: `${selectionBtn.y}px`,
              transform: 'translateX(-50%)',
            }}
            className="z-40"
          >
            <button
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onAppendToNote(selectionBtn.text);
                setSelectionBtn(null);
                window.getSelection()?.removeAllRanges();
              }}
              className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/50 bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xl transition hover:bg-emerald-500"
            >
              <FilePlus2 className="h-3.5 w-3.5" />
              {tr.addSelectionToNote}
            </button>
          </div>
        )}

        {/* Input box */}
        <div className="border-t border-slate-800 p-3">
          <div className="flex items-end gap-2 rounded-xl border border-slate-700 bg-slate-950 p-2 focus-within:border-indigo-500">
            <textarea
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              placeholder={tr.chatInputPh}
              className="max-h-36 flex-1 resize-none bg-transparent text-xs text-slate-100 placeholder:text-slate-500 focus:outline-hidden"
            />
            {isStreaming ? (
              <button
                type="button"
                onClick={handleStop}
                title={tr.chatStop}
                className="rounded-lg bg-rose-600 p-2 text-white hover:bg-rose-500"
              >
                <StopCircle className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSend}
                disabled={!input.trim()}
                title={tr.chatSend}
                className="rounded-lg bg-indigo-600 p-2 text-white transition hover:bg-indigo-500 disabled:opacity-40"
              >
                <Send className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </aside>
    );
  }
);

ChatPanel.displayName = 'ChatPanel';
