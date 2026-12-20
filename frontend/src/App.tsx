import React, {
  Suspense,
  lazy,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Settings,
  PanelLeft,
  PanelRight,
  ListTree,
  FileText,
  MessageSquare,
} from 'lucide-react';
import {
  createFolder,
  createNote,
  deleteFolder,
  deleteNote,
  getLibraryStats,
  getNote,
  getSettings,
  listFolders,
  listNotes,
  renameNote,
  saveNote,
} from './api/client';
import { Sidebar } from './components/Sidebar';
import { NoteWorkspace } from './components/NoteWorkspace';
import {
  ChatPanel,
  migrateChatHistory,
  removeChatHistory,
  removeFolderChatHistory,
} from './components/ChatPanel';
import { LibraryRankBadge } from './components/LibraryRankBadge';
import { AboutModal } from './components/AboutModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  applyFollowUpToMarkdown,
  extractToc,
  findSurroundingContext,
} from './utils/markdown';
import type {
  AppSettings,
  FollowUpSelection,
  InsertMode,
  LibraryStats,
  NoteSummary,
  SearchMatch,
  TocItem,
} from './types';

const FollowUpModal = lazy(() =>
  import('./components/FollowUpModal').then((m) => ({ default: m.FollowUpModal }))
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);

export default function App() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [libraryStats, setLibraryStats] = useState<LibraryStats | null>(null);
  const [activeNotePath, setActiveNotePath] = useState<string | null>(null);
  const [activeNoteName, setActiveNoteName] = useState<string>('');
  const [content, setContent] = useState<string>('');
  const [savedContent, setSavedContent] = useState<string>('');
  const [isSaving, setIsSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const [showLeftPane, setShowLeftPane] = useState(true);
  const [showRightPane, setShowRightPane] = useState(true);
  const [mobileTab, setMobileTab] = useState<'sidebar' | 'note' | 'chat'>('note');

  const [showSettings, setShowSettings] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [followUpSelection, setFollowUpSelection] = useState<FollowUpSelection | null>(null);
  const [jumpTarget, setJumpTarget] = useState<TocItem | null>(null);

  const isDirty = content !== savedContent;
  const deferredContent = useDeferredValue(content);
  const toc = useMemo(() => extractToc(deferredContent), [deferredContent]);

  const activeNotePathRef = useRef<string | null>(activeNotePath);
  const contentRef = useRef<string>(content);
  const isDirtyRef = useRef<boolean>(isDirty);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightSaveRef = useRef<Promise<void> | null>(null);
  const saveSeqRef = useRef<number>(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  activeNotePathRef.current = activeNotePath;
  contentRef.current = content;
  isDirtyRef.current = isDirty;

  const clearAutoSaveTimer = useCallback(() => {
    if (autoSaveTimerRef.current !== null) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  }, []);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2400);
  }, []);

  const loadNoteByPath = useCallback(
    async (notePath: string) => {
      loadAbortRef.current?.abort();
      const controller = new AbortController();
      loadAbortRef.current = controller;

      try {
        const data = await getNote(notePath, controller.signal);
        if (controller.signal.aborted) return;
        setActiveNotePath(data.path);
        setActiveNoteName(data.name);
        setContent(data.content);
        setSavedContent(data.content);
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        showToast(`노트 불러오기 실패: ${(err as Error).message}`);
      }
    },
    [showToast]
  );

  const refreshStats = useCallback(async () => {
    try {
      const s = await getLibraryStats();
      setLibraryStats(s);
    } catch {
      // ignore non-critical stats refresh errors
    }
  }, []);

  const refreshNotes = useCallback(
    async (selectFirstIfEmpty = false) => {
      const [list, folderList, statsData] = await Promise.all([
        listNotes(),
        listFolders(),
        getLibraryStats().catch(() => null),
      ]);
      setNotes(list);
      setFolders(folderList);
      if (statsData) setLibraryStats(statsData);
      if (selectFirstIfEmpty && list.length > 0) {
        await loadNoteByPath(list[0].path);
      }
    },
    [loadNoteByPath]
  );

  // Initial load
  useEffect(() => {
    (async () => {
      try {
        const [cfg, list, folderList, statsData] = await Promise.all([
          getSettings(),
          listNotes(),
          listFolders(),
          getLibraryStats().catch(() => null),
        ]);
        setSettings(cfg);
        setNotes(list);
        setFolders(folderList);
        if (statsData) setLibraryStats(statsData);
        if (list.length > 0) {
          await loadNoteByPath(list[0].path);
        }
      } catch (err) {
        showToast(`백엔드 연결 실패: ${(err as Error).message}`);
      }
    })();

    return () => {
      loadAbortRef.current?.abort();
      clearAutoSaveTimer();
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, [loadNoteByPath, showToast, clearAutoSaveTimer]);

  const waitForInFlightSave = useCallback(async () => {
    if (inFlightSaveRef.current) {
      await inFlightSaveRef.current;
    }
  }, []);

  const handleSaveNote = useCallback(
    async (overrideContent?: string) => {
      const targetPath = activeNotePathRef.current;
      if (!targetPath) return;
      clearAutoSaveTimer();

      // Serialize overlapping saves so older writes never overwrite newer content
      if (inFlightSaveRef.current) {
        await inFlightSaveRef.current;
        if (activeNotePathRef.current !== targetPath) return;
      }

      const seq = ++saveSeqRef.current;
      const body = overrideContent ?? contentRef.current;
      setIsSaving(true);

      const run = (async () => {
        try {
          await saveNote(targetPath, body);
          if (activeNotePathRef.current === targetPath && saveSeqRef.current === seq) {
            setSavedContent(body);
          }
          void refreshStats();
        } catch (err) {
          showToast(`저장 실패: ${(err as Error).message}`);
        } finally {
          if (saveSeqRef.current === seq) {
            setIsSaving(false);
          }
        }
      })();

      inFlightSaveRef.current = run;
      try {
        await run;
      } finally {
        if (inFlightSaveRef.current === run) {
          inFlightSaveRef.current = null;
        }
      }
    },
    [clearAutoSaveTimer, refreshStats, showToast]
  );

  // Debounced auto-save
  useEffect(() => {
    clearAutoSaveTimer();
    if (!activeNotePath || !isDirty) return;
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      handleSaveNote();
    }, 1200);
    return clearAutoSaveTimer;
  }, [activeNotePath, isDirty, content, handleSaveNote, clearAutoSaveTimer]);

  // Warn before closing tab with unsaved changes
  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  const handleSelectNote = useCallback(
    async (nextPath: string) => {
      if (nextPath === activeNotePathRef.current) {
        setMobileTab('note');
        return;
      }
      clearAutoSaveTimer();
      if (isDirtyRef.current && activeNotePathRef.current) {
        await handleSaveNote();
      }
      await loadNoteByPath(nextPath);
      setMobileTab('note');
    },
    [clearAutoSaveTimer, handleSaveNote, loadNoteByPath]
  );

  const handleCreateNote = useCallback(
    async (name: string) => {
      try {
        clearAutoSaveTimer();
        if (isDirtyRef.current && activeNotePathRef.current) {
          await handleSaveNote();
        }
        const created = await createNote(name);
        await refreshNotes(false);
        setActiveNotePath(created.path);
        setActiveNoteName(created.name);
        setContent(created.content);
        setSavedContent(created.content);
        setMobileTab('note');
        showToast(`'${created.name}.md' 노트를 생성했습니다.`);
      } catch (err) {
        showToast(`생성 실패: ${(err as Error).message}`);
      }
    },
    [clearAutoSaveTimer, handleSaveNote, refreshNotes, showToast]
  );

  const handleDeleteNote = useCallback(
    async (notePath: string) => {
      try {
        if (activeNotePathRef.current === notePath) {
          clearAutoSaveTimer();
        }
        await waitForInFlightSave();
        await deleteNote(notePath);
        removeChatHistory(notePath);
        const [nextList, statsData] = await Promise.all([
          listNotes(),
          getLibraryStats().catch(() => null),
        ]);
        setNotes(nextList);
        if (statsData) setLibraryStats(statsData);
        if (activeNotePathRef.current === notePath) {
          if (nextList.length > 0) {
            await loadNoteByPath(nextList[0].path);
          } else {
            setActiveNotePath(null);
            setActiveNoteName('');
            setContent('');
            setSavedContent('');
          }
        }
        showToast('노트를 삭제했습니다.');
      } catch (err) {
        showToast(`삭제 실패: ${(err as Error).message}`);
      }
    },
    [clearAutoSaveTimer, loadNoteByPath, showToast]
  );

  const handleCreateFolder = useCallback(
    async (folderPath: string) => {
      try {
        await createFolder(folderPath);
        await refreshNotes(false);
        showToast(`'${folderPath}' 폴더를 생성했습니다.`);
      } catch (err) {
        showToast(`폴더 생성 실패: ${(err as Error).message}`);
      }
    },
    [refreshNotes, showToast]
  );

  const handleDeleteFolder = useCallback(
    async (folderPath: string, hasChildren: boolean) => {
      const msg = hasChildren
        ? `'${folderPath}' 폴더와 안의 모든 노트를 함께 삭제할까요?`
        : `'${folderPath}' 폴더를 삭제할까요?`;
      if (!window.confirm(msg)) return;
      const affectsActive = Boolean(
        activeNotePathRef.current &&
          (activeNotePathRef.current === folderPath ||
            activeNotePathRef.current.startsWith(`${folderPath}/`))
      );
      if (affectsActive) {
        clearAutoSaveTimer();
      }
      try {
        await waitForInFlightSave();
        await deleteFolder(folderPath, hasChildren);
        removeFolderChatHistory(folderPath);
        const [nextNotes, nextFolders, statsData] = await Promise.all([
          listNotes(),
          listFolders(),
          getLibraryStats().catch(() => null),
        ]);
        setNotes(nextNotes);
        setFolders(nextFolders);
        if (statsData) setLibraryStats(statsData);
        if (affectsActive) {
          if (nextNotes.length > 0) {
            await loadNoteByPath(nextNotes[0].path);
          } else {
            setActiveNotePath(null);
            setActiveNoteName('');
            setContent('');
            setSavedContent('');
          }
        }
        showToast(`'${folderPath}' 폴더를 삭제했습니다.`);
      } catch (err) {
        showToast(`폴더 삭제 실패: ${(err as Error).message}`);
      }
    },
    [clearAutoSaveTimer, loadNoteByPath, showToast]
  );

  const handleRenameNote = useCallback(
    async (oldPath: string, newName: string) => {
      try {
        await waitForInFlightSave();
        if (activeNotePathRef.current === oldPath && isDirtyRef.current) {
          await handleSaveNote();
        }
        const renamed = await renameNote(oldPath, newName);
        migrateChatHistory(oldPath, renamed.path);
        await refreshNotes(false);
        if (activeNotePathRef.current === oldPath) {
          setActiveNotePath(renamed.path);
          setActiveNoteName(renamed.name);
        }
        showToast(`노트 이름을 '${renamed.name}.md'(으)로 변경했습니다.`);
      } catch (err) {
        showToast(`이름 변경 실패: ${(err as Error).message}`);
      }
    },
    [handleSaveNote, refreshNotes, showToast]
  );

  const handleMoveNote = useCallback(
    async (notePath: string, targetFolder: string) => {
      const fileName = notePath.includes('/')
        ? notePath.slice(notePath.lastIndexOf('/') + 1)
        : notePath;
      const newPath = targetFolder ? `${targetFolder}/${fileName}` : fileName;
      if (newPath === notePath) return;

      try {
        await waitForInFlightSave();
        if (activeNotePathRef.current === notePath && isDirtyRef.current) {
          await handleSaveNote();
        }
        const moved = await renameNote(notePath, newPath);
        migrateChatHistory(notePath, moved.path);
        await refreshNotes(false);
        if (activeNotePathRef.current === notePath) {
          setActiveNotePath(moved.path);
          setActiveNoteName(moved.name);
        }
        showToast(
          targetFolder
            ? `'${moved.name}' 노트를 '${targetFolder}' 폴더로 이동했습니다.`
            : `'${moved.name}' 노트를 최상위 폴더로 이동했습니다.`
        );
      } catch (err) {
        showToast(`이동 실패: ${(err as Error).message}`);
      }
    },
    [handleSaveNote, refreshNotes, showToast]
  );

  const handleJumpToSearchMatch = useCallback(
    async (match: SearchMatch) => {
      await handleSelectNote(match.path);
      setJumpTarget({ id: '', level: 1, text: match.snippet, line: match.line });
    },
    [handleSelectNote]
  );

  const handleAppendToNote = useCallback(
    async (snippet: string) => {
      if (!activeNotePathRef.current) {
        showToast('먼저 왼쪽에서 노트를 선택하거나 생성해 주세요.');
        return;
      }
      const next = `${contentRef.current.trimEnd()}\n\n${snippet.trim()}\n`;
      setContent(next);
      await handleSaveNote(next);
      showToast('선택한 내용을 마크다운 노트에 추가했습니다.');
    },
    [handleSaveNote, showToast]
  );

  const handleApplyFollowUp = useCallback(
    async (question: string, answer: string, mode: InsertMode) => {
      if (!followUpSelection) return;
      const { updatedMarkdown, footnoteNumber } = applyFollowUpToMarkdown(
        contentRef.current,
        followUpSelection,
        question,
        answer,
        mode
      );
      setContent(updatedMarkdown);
      setFollowUpSelection(null);
      await handleSaveNote(updatedMarkdown);
      showToast(
        mode === 'footnote'
          ? `주석 [^${footnoteNumber}]을(를) 노트에 추가했습니다.`
          : '추가 질문 답변을 선택한 위치 아래에 삽입했습니다.'
      );
    },
    [followUpSelection, handleSaveNote, showToast]
  );

  const handleRefreshNotes = useCallback(() => {
    refreshNotes(false);
  }, [refreshNotes]);

  const handleJumpToHeading = useCallback((item: TocItem) => {
    setJumpTarget({ ...item });
    setMobileTab('note');
  }, []);

  const handleSaveCurrent = useCallback(() => {
    handleSaveNote();
  }, [handleSaveNote]);

  const handleAskFollowUp = useCallback((selection: FollowUpSelection) => {
    setFollowUpSelection(selection);
  }, []);

  const handleOpenSettings = useCallback(() => {
    setShowSettings(true);
  }, []);

  const activeModel = settings?.model || 'gemini/gemini-2.5-flash';

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
      {/* Top Navbar */}
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-slate-800 bg-slate-900 px-3.5">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setShowLeftPane((v) => !v)}
            title="목차/노트 사이드바 토글"
            className="hidden rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 md:inline-flex"
          >
            <PanelLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setShowAbout(true)}
            title="My Tiny Library 정보 보기"
            className="flex items-center gap-2.5 rounded-lg px-1.5 py-1 text-left transition hover:bg-slate-800/70"
          >
            <img
              src="/icon-192.png?v=mtl3"
              alt="My Tiny Library"
              className="h-7 w-7 rounded-md object-cover shadow-sm ring-1 ring-slate-700/60"
            />
            <span className="text-sm font-bold tracking-tight text-slate-100">
              My Tiny <span className="text-indigo-400">Library</span>
            </span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <LibraryRankBadge stats={libraryStats} />
          <button
            type="button"
            onClick={handleOpenSettings}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-indigo-500 hover:text-white"
          >
            <Settings className="h-3.5 w-3.5 text-indigo-400" />
            <span className="hidden sm:inline">API 키 / 설정</span>
          </button>
          <button
            type="button"
            onClick={() => setShowRightPane((v) => !v)}
            title="AI 채팅창 토글"
            className="hidden rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 md:inline-flex"
          >
            <PanelRight className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Main 3-Pane Body (Responsive) */}
      <main className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Sidebar (Notes + Real-time TOC) */}
        <div
          className={`${
            mobileTab === 'sidebar' ? 'flex w-full' : 'hidden'
          } ${showLeftPane ? 'md:flex md:w-64 lg:w-72' : 'md:hidden'} shrink-0`}
        >
          <Sidebar
            notes={notes}
            folders={folders}
            activeNotePath={activeNotePath}
            toc={toc}
            notesDir={settings?.notes_dir || ''}
            onSelectNote={handleSelectNote}
            onCreateNote={handleCreateNote}
            onRenameNote={handleRenameNote}
            onDeleteNote={handleDeleteNote}
            onCreateFolder={handleCreateFolder}
            onDeleteFolder={handleDeleteFolder}
            onMoveNote={handleMoveNote}
            onRefreshNotes={handleRefreshNotes}
            onJumpToHeading={handleJumpToHeading}
            onJumpToSearchMatch={handleJumpToSearchMatch}
          />
        </div>

        {/* Center Markdown Workspace */}
        <div
          className={`${
            mobileTab === 'note' ? 'flex' : 'hidden'
          } min-w-0 flex-1 md:flex`}
        >
          <ErrorBoundary
            title="워크스페이스 렌더링 오류"
            description="노트를 표시하는 중 예기치 않은 오류가 발생했습니다."
            resetKey={activeNotePath}
          >
            <NoteWorkspace
              notePath={activeNotePath}
              noteName={activeNoteName}
              content={content}
              isDirty={isDirty}
              isSaving={isSaving}
              jumpTarget={jumpTarget}
              onChangeContent={setContent}
              onSave={handleSaveCurrent}
              onAskFollowUp={handleAskFollowUp}
              onCreateFirstNote={() => void handleCreateNote('새 노트')}
              onNotify={showToast}
            />
          </ErrorBoundary>
        </div>

        {/* Right AI Chat Panel */}
        <div
          className={`${
            mobileTab === 'chat' ? 'flex w-full' : 'hidden'
          } ${showRightPane ? 'md:flex md:w-[360px] lg:w-[420px]' : 'md:hidden'} shrink-0`}
        >
          <ChatPanel
            activeModel={activeModel}
            notePath={activeNotePath}
            noteTitle={activeNoteName}
            noteContent={deferredContent}
            onAppendToNote={handleAppendToNote}
            onOpenSettings={handleOpenSettings}
          />
        </div>
      </main>

      {/* Mobile Bottom Navigation (for Android/PWA readiness) */}
      <nav className="flex h-12 shrink-0 items-center justify-around border-t border-slate-800 bg-slate-900 md:hidden">
        <button
          type="button"
          onClick={() => setMobileTab('sidebar')}
          className={`flex flex-col items-center gap-0.5 text-[10px] ${
            mobileTab === 'sidebar' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <ListTree className="h-4 w-4" />
          목차/노트
        </button>
        <button
          type="button"
          onClick={() => setMobileTab('note')}
          className={`flex flex-col items-center gap-0.5 text-[10px] ${
            mobileTab === 'note' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <FileText className="h-4 w-4" />
          마크다운
        </button>
        <button
          type="button"
          onClick={() => setMobileTab('chat')}
          className={`flex flex-col items-center gap-0.5 text-[10px] ${
            mobileTab === 'chat' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <MessageSquare className="h-4 w-4" />
          AI 채팅
        </button>
      </nav>

      {/* Follow-up Modal (Lazy-loaded) */}
      {followUpSelection && (
        <Suspense fallback={null}>
          <FollowUpModal
            selectedText={followUpSelection.text}
            surroundingContext={findSurroundingContext(content, followUpSelection)}
            noteTitle={activeNoteName}
            activeModel={activeModel}
            onClose={() => setFollowUpSelection(null)}
            onApply={handleApplyFollowUp}
          />
        </Suspense>
      )}

      {/* About Modal */}
      {showAbout && <AboutModal onClose={() => setShowAbout(false)} />}

      {/* Settings Modal (Lazy-loaded) */}
      {showSettings && settings && (
        <Suspense fallback={null}>
          <SettingsModal
            settings={settings}
            onClose={() => setShowSettings(false)}
            onSaved={async (updated) => {
              const dirChanged = settings?.notes_dir !== updated.notes_dir;
              setSettings(updated);
              if (dirChanged) {
                clearAutoSaveTimer();
                setActiveNotePath(null);
                setActiveNoteName('');
                setContent('');
                setSavedContent('');
                await refreshNotes(true);
              } else {
                await refreshNotes(!activeNotePath);
              }
              showToast(`설정이 저장되었습니다 (${updated.model})`);
            }}
          />
        </Suspense>
      )}

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-16 left-1/2 z-50 -translate-x-1/2 rounded-full border border-indigo-500/40 bg-slate-900/95 px-4 py-2 text-xs font-medium text-slate-100 shadow-2xl md:bottom-5">
          {toast}
        </div>
      )}
    </div>
  );
}
