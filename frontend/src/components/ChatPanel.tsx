import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Send,
  FilePlus2,
  Copy,
  Check,
  Trash2,
  Loader2,
  StopCircle,
  BookOpen,
  Settings2,
} from 'lucide-react';
import { RichMarkdown } from './RichMarkdown';
import { streamChat } from '../api/client';
import { selectionToMarkdown } from '../utils/selectionSource';
import { useWebSearchSwitch } from '../utils/useWebSearchSwitch';
import type { AppSettings, ChatMessage } from '../types';

interface ChatPanelProps {
  activeModel: string;
  settings: AppSettings;
  settingsLoaded: boolean;
  onToast: (msg: string) => void;
  notePath: string | null;
  /** Changes only when a different note is opened (rename/move keep it). */
  noteSessionKey: number;
  noteTitle: string;
  noteContent: string;
  onAppendToNote: (markdownSnippet: string) => void;
  onOpenSettings: () => void;
}

const MAX_STORED_MESSAGES = 50;
const CHAT_STORAGE_PREFIX = 'studymd_chat_history:';
const INCLUDE_NOTE_KEY = 'studymd_chat_include_note';

function loadIncludeNote(): boolean {
  try {
    return localStorage.getItem(INCLUDE_NOTE_KEY) !== '0';
  } catch {
    return true;
  }
}

/** Messages worth sending back to the AI: no empty answers, no error notices. */
export function historyForRequest(messages: ChatMessage[]): { role: 'user' | 'assistant'; content: string }[] {
  return messages
    .filter((m) => !m.isError && (m.role === 'user' || m.content.trim() !== ''))
    .map((m) => ({ role: m.role, content: m.content }));
}

export function migrateChatHistory(oldNotePath: string, newNotePath: string): void {
  if (!oldNotePath || !newNotePath || oldNotePath === newNotePath) return;
  try {
    const oldKey = `${CHAT_STORAGE_PREFIX}${oldNotePath}`;
    const newKey = `${CHAT_STORAGE_PREFIX}${newNotePath}`;
    const existing = localStorage.getItem(oldKey);
    if (existing !== null) {
      localStorage.setItem(newKey, existing);
      localStorage.removeItem(oldKey);
    }
  } catch {
    // ignore storage errors
  }
}

export function removeChatHistory(notePath: string): void {
  if (!notePath) return;
  try {
    localStorage.removeItem(`${CHAT_STORAGE_PREFIX}${notePath}`);
  } catch {
    // ignore
  }
}

export function removeFolderChatHistory(folderPath: string): void {
  if (!folderPath) return;
  try {
    const prefix = `${CHAT_STORAGE_PREFIX}${folderPath}/`;
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k === `${CHAT_STORAGE_PREFIX}${folderPath}` || k.startsWith(prefix))) {
        toRemove.push(k);
      }
    }
    toRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // ignore
  }
}

function getStorageKey(notePath: string | null): string {
  return `${CHAT_STORAGE_PREFIX}${notePath || '__default__'}`;
}

function loadStoredMessages(notePath: string | null): ChatMessage[] {
  try {
    const raw = localStorage.getItem(getStorageKey(notePath));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is ChatMessage =>
          item &&
          typeof item.id === 'string' &&
          (item.role === 'user' || item.role === 'assistant') &&
          typeof item.content === 'string' &&
          (item.role === 'user' || item.content.trim() !== '')
      )
      .slice(-MAX_STORED_MESSAGES);
  } catch {
    return [];
  }
}

function saveStoredMessages(notePath: string | null, messages: ChatMessage[]): void {
  try {
    const key = getStorageKey(notePath);
    if (messages.length === 0) {
      localStorage.removeItem(key);
    } else {
      const keep = messages.filter((m) => m.role === 'user' || m.content.trim() !== '');
      localStorage.setItem(key, JSON.stringify(keep.slice(-MAX_STORED_MESSAGES)));
    }
  } catch {
    // Ignore storage quota / private mode errors
  }
}

interface ChatMessageItemProps {
  message: ChatMessage;
  showThinking: boolean;
  isCopied: boolean;
  isAdded: boolean;
  onAddWhole: (id: string, content: string) => void;
  onCopy: (id: string, content: string) => void;
}

const ChatMessageItem: React.FC<ChatMessageItemProps> = React.memo(
  ({ message, showThinking, isCopied, isAdded, onAddWhole, onCopy }) => {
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
            <div className="prose prose-invert prose-xs max-w-none prose-p:my-1.5 prose-pre:bg-slate-900 prose-code:text-indigo-300">
              <RichMarkdown
                content={message.content || (showThinking ? '생각 중...' : '')}
                sourcePositions={Boolean(message.content)}
              />
            </div>
          )}
        </div>

        {message.role === 'assistant' && message.content && !message.isError && (
          <div className="mt-1.5 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onAddWhole(message.id, message.content)}
              className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-300 transition hover:bg-indigo-500/20"
            >
              {isAdded ? (
                <>
                  <Check className="h-3 w-3 text-emerald-400" />
                  노트에 추가됨
                </>
              ) : (
                <>
                  <FilePlus2 className="h-3 w-3" />
                  노트에 추가
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => onCopy(message.id, message.content)}
              className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-slate-900 px-2 py-1 text-[11px] text-slate-400 transition hover:text-slate-200"
            >
              {isCopied ? (
                <>
                  <Check className="h-3 w-3 text-emerald-400" />
                  복사됨
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  복사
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
    noteContent,
    onAppendToNote,
    onOpenSettings,
  }) => {
    const [messages, setMessages] = useState<ChatMessage[]>(() =>
      loadStoredMessages(notePath)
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

    const listRef = useRef<HTMLDivElement | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const pendingDeltaRef = useRef<string>('');
    const rafIdRef = useRef<number | null>(null);
    const streamingMsgIdRef = useRef<string | null>(null);
    const loadedNotePathRef = useRef<string | null>(notePath);
    const loadedSessionRef = useRef<number>(noteSessionKey);
    const messagesRef = useRef<ChatMessage[]>(messages);
    messagesRef.current = messages;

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
      setMessages((prev) =>
        prev.map((m) =>
          m.id === targetId ? { ...m, content: m.content + chunk } : m
        )
      );
    }, [cancelRaf]);

    // Follow the open note: a rename/move only changes where history is stored;
    // opening another note saves this conversation (even mid-answer) and loads the other.
    useEffect(() => {
      if (loadedNotePathRef.current === notePath && loadedSessionRef.current === noteSessionKey) return;

      if (loadedSessionRef.current === noteSessionKey) {
        // Same note, new path (rename/move): history was migrated, keep streaming.
        loadedNotePathRef.current = notePath;
        return;
      }

      // Mid-answer: keep the previous note's exchange, including the partial answer.
      // (When idle, history is already saved by the effect below.)
      const streamingId = streamingMsgIdRef.current;
      if (streamingId) {
        const pending = pendingDeltaRef.current;
        const previous = messagesRef.current.map((m) =>
          m.id === streamingId && pending ? { ...m, content: m.content + pending } : m
        );
        saveStoredMessages(loadedNotePathRef.current, previous);
      }

      abortRef.current?.abort();
      abortRef.current = null;
      cancelRaf();
      pendingDeltaRef.current = '';
      streamingMsgIdRef.current = null;
      setIsStreaming(false);

      loadedNotePathRef.current = notePath;
      loadedSessionRef.current = noteSessionKey;
      setMessages(loadStoredMessages(notePath));
    }, [notePath, noteSessionKey, cancelRaf]);

    // Persist chat history per note (only when not actively streaming to avoid 60fps localStorage writes)
    useEffect(() => {
      if (isStreaming) return;
      if (loadedNotePathRef.current !== notePath) return;
      saveStoredMessages(notePath, messages);
    }, [messages, isStreaming, notePath]);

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
        timestamp: new Date().toLocaleTimeString('ko-KR', {
          hour: '2-digit',
          minute: '2-digit',
        }),
      };
      const assistantId = `a-${Date.now() + 1}`;
      const assistantMsg: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        timestamp: new Date().toLocaleTimeString('ko-KR', {
          hour: '2-digit',
          minute: '2-digit',
        }),
      };

      const nextHistory = [...messages, userMsg];
      setMessages([...nextHistory, assistantMsg]);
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
          note_context: includeNoteContext ? noteContent : undefined,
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
                content: `> ⚠️ **오류**: ${err}`,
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
        onAppendToNote(content);
        setAddedId(id);
        setTimeout(() => setAddedId((prev) => (prev === id ? null : prev)), 1500);
      },
      [onAppendToNote]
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
            <span className="text-xs font-semibold text-slate-100">AI 채팅</span>
            <button
              type="button"
              onClick={onOpenSettings}
              title="클릭하여 AI 모델 / API 키 변경"
              className="inline-flex max-w-[160px] items-center gap-1 truncate rounded-md border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-indigo-300 hover:border-indigo-500"
            >
              <Settings2 className="h-3 w-3 shrink-0" />
              <span className="truncate">{activeModel}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => setMessages([])}
            disabled={messages.length === 0 || isStreaming}
            title="대화 내용 비우기"
            className="rounded p-1 text-slate-500 hover:bg-slate-800 hover:text-slate-300 disabled:opacity-40"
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
              className="rounded border-slate-600 bg-slate-900 text-indigo-500 focus:ring-0"
            />
            <BookOpen className="h-3.5 w-3.5 text-indigo-400" />
            <span>현재 노트 내용 참고</span>
          </label>
          <span className="text-[10px] text-slate-500">드래그로 부분 삽입 가능</span>
        </div>

        {/* Web search switch */}
        <div className="flex items-center border-b border-slate-800/80 bg-slate-950/40 px-3.5 py-1.5 text-[11px]">
          <button
            type="button"
            role="switch"
            aria-checked={webSearch.on}
            onClick={webSearch.toggle}
            title={webSearch.blockReason ?? '답변을 쓰기 전에 웹에서 검색합니다'}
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
            <span>🌐 웹 검색</span>
          </button>
        </div>

        {/* Messages */}
        <div
          ref={listRef}
          onMouseUp={handleChatMouseUp}
          className="flex-1 space-y-4 overflow-y-auto p-3.5"
        >
          {messages.length === 0 ? (
            <div className="mt-10 space-y-3 text-center">
              <p className="text-xs font-medium text-slate-300">
                공부할 주제를 자유롭게 질문해 보세요
              </p>
              <p className="text-[11px] leading-relaxed text-slate-500">
                답변 전체를 <strong className="text-slate-300">[노트에 추가]</strong>하거나,
                <br />
                원하는 문단만 드래그해서 마크다운 노트에 옮길 수 있습니다.
              </p>
            </div>
          ) : (
            messages.map((msg, idx) => (
              <ChatMessageItem
                key={msg.id}
                message={msg}
                showThinking={isStreaming && idx === lastMsgIndex && !msg.content}
                isCopied={copiedId === msg.id}
                isAdded={addedId === msg.id}
                onAddWhole={handleAddWhole}
                onCopy={handleCopy}
              />
            ))
          )}
          {statusLine && (
            <p className="text-[10px] text-slate-500">{statusLine}</p>
          )}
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
              선택 영역 노트에 추가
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
              placeholder="AI에게 질문하기 (Enter 전송, Shift+Enter 줄바꿈)"
              className="max-h-36 flex-1 resize-none bg-transparent text-xs text-slate-100 placeholder-slate-500 focus:outline-none"
            />
            {isStreaming ? (
              <button
                type="button"
                onClick={handleStop}
                title="생성 중지"
                className="rounded-lg bg-rose-600 p-2 text-white hover:bg-rose-500"
              >
                <StopCircle className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSend}
                disabled={!input.trim()}
                title="전송"
                className="rounded-lg bg-indigo-600 p-2 text-white transition hover:bg-indigo-500 disabled:opacity-40"
              >
                {isStreaming ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
              </button>
            )}
          </div>
        </div>
      </aside>
    );
  }
);

ChatPanel.displayName = 'ChatPanel';
