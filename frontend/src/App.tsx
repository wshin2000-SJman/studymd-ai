import {
  Suspense,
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
  getErrorStatus,
  getLibraryStats,
  getNote,
  getSettings,
  listFolders,
  listNotesInfo,
  renameNote,
  saveNote,
  listPlugins,
  getPluginConfig,
  setPluginConfig,
  streamChat,
  transcribeAudio,
  speakText,
  updateSettings,
} from './api/client';
import { createHost } from './plugins/host';
import { loadPlugins, type PluginModule } from './plugins/loader';
import { Sidebar } from './components/Sidebar';
import { NoteWorkspace, retryEditorLoad } from './components/NoteWorkspace';
import { ChatPanel } from './components/ChatPanel';
import {
  migrateChatHistory,
  reportChatSave,
  removeChatHistory,
  removeFolderChatHistory,
} from './utils/chatStore';
import { LibraryRankBadge } from './components/LibraryRankBadge';
import { AboutModal } from './components/AboutModal';
import { ErrorBoundary, panelFallback } from './components/ErrorBoundary';
import {
  applyFollowUpToMarkdown,
  extractToc,
  findSurroundingContext,
  stableToc,
} from './utils/markdown';
import { SaveQueue, type SaveResult } from './utils/saveQueue';
import { adoptLandedSave, switchNote, type LeaveResult, type UnansweredSave } from './utils/noteSwitch';
import { applyDropSpotAnswer, hasDropSpot, insertAtDropSpot, stripDropSpots } from './utils/dropSpot';
import { useLinksFeature } from './utils/linksFeature';
import { backlinksFor, newNotePathFor, parseWikiTarget, resolveWikiTarget, type Backlink } from './utils/wikiLink';
import { useNoteLinks } from './utils/useNoteLinks';
import { lazyWithRetry } from './utils/lazyWithRetry';
import { voiceSettingsOrDefault } from './utils/voiceSettings';
import { forgetLastNote, setLastNote } from './utils/lastNote';
import { useT, useLang } from './i18n/useT';
import { getLang, setLang, t } from './i18n/index';
import logo192 from './assets/logo-192.png';
import type {
  AppSettings,
  FollowUpSelection,
  InsertMode,
  LibraryStats,
  NoteContent,
  NoteSummary,
  SearchMatch,
  TocItem,
} from './types';

const FollowUpModal = lazyWithRetry(() =>
  import('./components/FollowUpModal').then((m) => ({ default: m.FollowUpModal }))
);
const SettingsModal = lazyWithRetry(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const GraphModal = lazyWithRetry(() => import('./components/GraphModal'));

/** Shown when settings can't be loaded, so the settings window still opens. */
const FALLBACK_SETTINGS: AppSettings = {
  provider: 'gemini',
  model: '',
  api_keys_masked: {},
  has_api_keys: {},
  notes_dir: '',
  system_prompt: '',
  presets: {},
  provider_bases: {},
};

type ConflictChoice = 'overwrite' | 'reload' | 'cancel';
type SaveOptions = { force?: boolean; manual?: boolean };

export default function App() {
  const lang = useLang();
  const tr = useT();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [notesTruncated, setNotesTruncated] = useState(false);
  const linksOn = useLinksFeature();
  const [folders, setFolders] = useState<string[]>([]);
  const [libraryStats, setLibraryStats] = useState<LibraryStats | null>(null);
  const [activeNotePath, setActiveNotePath] = useState<string | null>(null);
  const [activeNoteName, setActiveNoteName] = useState<string>('');
  // Changes only when a different note is opened (rename/move keep it).
  const [noteSessionKey, setNoteSessionKey] = useState(0);
  const [content, setContent] = useState<string>('');
  // True when the editor text differs from the text last saved or loaded.
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveErrorCount, setSaveErrorCount] = useState(0);
  const [saveBlocked, setSaveBlocked] = useState(false);
  const [autosaveNudge, setAutosaveNudge] = useState(0);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  // An important notice that stays until the user closes it (own slot: toasts never replace it).
  const [stickyNotice, setStickyNotice] = useState<string | null>(null);
  const [serverGone, setServerGone] = useState(false);

  const [showLeftPane, setShowLeftPane] = useState(true);
  const [showRightPane, setShowRightPane] = useState(true);
  const [mobileTab, setMobileTab] = useState<'sidebar' | 'note' | 'chat'>('note');

  const [showSettings, setShowSettings] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [followUpSelection, setFollowUpSelection] = useState<FollowUpSelection | null>(null);
  const [jumpTarget, setJumpTarget] = useState<TocItem | null>(null);

  const deferredContent = useDeferredValue(content);
  // Same array while the headings don't change, so the sidebar and preview don't redraw.
  const tocRef = useRef<TocItem[] | null>(null);
  const noteHasDropSpot = useMemo(
    () => (followUpSelection ? hasDropSpot(content) : false),
    [followUpSelection, content]
  );
  const toc = useMemo(() => {
    tocRef.current = stableToc(tocRef.current, extractToc(deferredContent));
    return tocRef.current;
  }, [deferredContent]);

  const activeNotePathRef = useRef<string | null>(activeNotePath);
  // The editor text, kept current by every content change (not only on render).
  const contentRef = useRef<string>(content);
  // Text last saved or loaded; isDirty compares against it.
  const savedTextRef = useRef<string>('');
  const dirtyCheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Every save, and every rename/move/delete, runs through this queue one at a time.
  const [saveQueue] = useState(() => new SaveQueue());
  // Bumped synchronously whenever a different note is shown (rename/move keep it).
  const sessionRef = useRef(0);
  // Text last confirmed on disk for the open note.
  const lastSavedBodyRef = useRef<string>('');
  // A save of `body` to `path` got no answer: it may have landed. Checked before the next save.
  const unansweredSaveRef = useRef<UnansweredSave | null>(null);
  // Chat-history removals for a deleted note, run after the next note is shown.
  const afterSwitchRef = useRef<Array<() => void>>([]);
  // The open note was just deleted (until the next note is shown): never save to it.
  const deletedPathRef = useRef<string | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // File time (ms) of the version we loaded/saved last; sent as base_mtime.
  const baseMtimeRef = useRef<number | undefined>(undefined);
  // Autosave is paused for this path after a conflict or missing file, until a manual save.
  const autosaveBlockedRef = useRef<string | null>(null);
  // A rename/move/delete of this path is running: don't save to it meanwhile.
  const pathOpRef = useRef<string | null>(null);
  const saveErrorCountRef = useRef(0);
  const conflictResolveRef = useRef<((choice: ConflictChoice) => void) | null>(null);
  const notesTruncatedRef = useRef(false);

  activeNotePathRef.current = activeNotePath;
  const activeNoteNameRef = useRef(activeNoteName);
  activeNoteNameRef.current = activeNoteName;
  setLastNote(activeNotePath, content);
  saveErrorCountRef.current = saveErrorCount;

  const clearAutoSaveTimer = useCallback(() => {
    if (autoSaveTimerRef.current !== null) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  }, []);

  /** The open note has text that is not on disk yet (refs: current even between renders). */
  const hasUnsavedEdits = useCallback(
    () => Boolean(activeNotePathRef.current) && contentRef.current !== lastSavedBodyRef.current,
    []
  );

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, message.length > 40 ? 4500 : 2400);
  }, []);

  // Plugins: two stable elements they draw into, then load the enabled ones once per page
  // (the ref also stops React StrictMode's second dev-mode run). No unload: turning one off needs a reload.
  const [pluginSlots] = useState(() => ({
    topBar: document.createElement('div'),
    overlay: document.createElement('div'),
    header: document.createElement('div'),
  }));
  const attachHeaderSlot = useCallback(
    (el: HTMLDivElement | null) => {
      if (el) el.appendChild(pluginSlots.header);
    },
    [pluginSlots]
  );
  // Set every render: the handlers are defined further down.
  const openNoteForPluginRef = useRef<(path: string) => Promise<void>>(async () => {});
  const refreshNotesForPluginRef = useRef<() => Promise<void>>(async () => {});
  const attachOverlay = useCallback(
    (el: HTMLDivElement | null) => {
      if (el) el.appendChild(pluginSlots.overlay);
    },
    [pluginSlots]
  );
  const pluginsStartedRef = useRef(false);
  useEffect(() => {
    pluginSlots.topBar.className = 'flex shrink-0 items-center gap-1';
    pluginSlots.header.className = 'flex shrink-0 items-center gap-1';
    if (pluginsStartedRef.current) return;
    pluginsStartedRef.current = true;
    listPlugins()
      .then((res) =>
        loadPlugins(
          res.plugins,
          (url) => import(/* @vite-ignore */ url) as Promise<PluginModule>,
          (p) =>
            createHost(p.id, {
              appVersion: res.app_version,
              slots: pluginSlots,
              openNote: (path) => openNoteForPluginRef.current(path),
              refreshNotes: () => refreshNotesForPluginRef.current(),
              api: {
                createNote: (name, content) => createNote(name, content),
                saveNote: (path, content, baseMtime) => saveNote(path, content, { baseMtime }),
                streamChat: (params, cb, signal) => streamChat(params, cb, signal),
                transcribe: transcribeAudio,
                speak: speakText,
                getVoiceSettings: async () => {
                  const s = await getSettings();
                  return {
                    voice: voiceSettingsOrDefault(s.voice),
                    hasLocalKey: s.has_api_keys?.voice_local === true,
                    hasKey: s.has_api_keys ?? {},
                  };
                },
                setVoiceSettings: async (voice, localKey) => {
                  await updateSettings({
                    voice,
                    ...(localKey !== undefined ? { api_keys: { voice_local: localKey } } : {}),
                  });
                },
              },
              notify: showToast,
              currentNote: () => {
                const path = activeNotePathRef.current;
                return path ? { path, name: activeNoteNameRef.current } : null;
              },
              getConfig: getPluginConfig,
              setConfig: setPluginConfig,
            }),
          (p, err) => {
            console.error(`plugin ${p.id}`, err);
            showToast(t().pluginLoadFailed(p.name[getLang()] || p.id));
          }
        )
      )
      .catch(() => {});
  }, [pluginSlots, showToast]);

  /** Stores settings fetched from the server; tells the user once if the server had to reset a corrupt file. */
  const applyLoadedSettings = useCallback(
    (loaded: AppSettings) => {
      setSettings(loaded);
      if (loaded.settings_reset_backup) {
        setStickyNotice(
          t().settingsResetNotice(loaded.settings_reset_backup)
        );
      }
    },
    []
  );

  const clearDirtyCheck = useCallback(() => {
    if (dirtyCheckTimerRef.current !== null) {
      clearTimeout(dirtyCheckTimerRef.current);
      dirtyCheckTimerRef.current = null;
    }
  }, []);

  /** Shows `text` in the editor as the saved state (a loaded note, or none). */
  const resetContent = useCallback(
    (text: string) => {
      clearDirtyCheck();
      contentRef.current = text;
      savedTextRef.current = text;
      setContent(text);
      setIsDirty(false);
    },
    [clearDirtyCheck]
  );

  /** `text` is now on disk: the note is clean if the editor still shows it. */
  // Bumped 1.5 s after a save finishes, so backlink counts pick up new [[links]] (one fetch per pause).
  const [savedTick, setSavedTick] = useState(0);
  const savedTickTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (savedTickTimerRef.current !== null) window.clearTimeout(savedTickTimerRef.current);
  }, []);

  const markSaved = useCallback(
    (text: string) => {
      clearDirtyCheck();
      savedTextRef.current = text;
      setIsDirty(contentRef.current !== text);
      if (savedTickTimerRef.current !== null) window.clearTimeout(savedTickTimerRef.current);
      savedTickTimerRef.current = window.setTimeout(() => {
        savedTickTimerRef.current = null;
        setSavedTick((n) => n + 1);
      }, 1500);
    },
    [clearDirtyCheck]
  );

  /**
   * An edit. A different length is surely unsaved; an equal length (Korean
   * typing, undo back to the saved text) is compared once typing pauses, so a
   * big note is not compared in full on every key.
   */
  const updateContent = useCallback(
    (next: string) => {
      // The editor echoes text set from outside (after a load, a chat append or a
      // follow-up insert): nothing changed, so keep the dirty state and autosave as they are.
      const current = contentRef.current;
      if (next.length === current.length && next === current) return;
      clearDirtyCheck();
      contentRef.current = next;
      // Also at render; this one keeps the crash screen's copy current if that render throws.
      setLastNote(activeNotePathRef.current, next);
      setContent(next);
      setIsDirty(true);
      if (next.length !== savedTextRef.current.length) return;
      dirtyCheckTimerRef.current = setTimeout(() => {
        dirtyCheckTimerRef.current = null;
        if (contentRef.current === savedTextRef.current) setIsDirty(false);
      }, 250);
    },
    [clearDirtyCheck]
  );

  const setBlocked = useCallback((path: string | null) => {
    autosaveBlockedRef.current = path;
    setSaveBlocked(path !== null);
  }, []);

  /** Shows a freshly loaded note (a new editor session: undo history starts over). */
  const showLoadedNote = useCallback(
    (data: NoteContent) => {
      sessionRef.current += 1;
      lastSavedBodyRef.current = data.content;
      unansweredSaveRef.current = null;
      deletedPathRef.current = null;
      activeNotePathRef.current = data.path;
      setActiveNotePath(data.path);
      setActiveNoteName(data.name);
      resetContent(data.content);
      baseMtimeRef.current = typeof data.mtime === 'number' ? data.mtime : undefined;
      setBlocked(null);
      setSaveErrorCount(0);
      setNoteSessionKey((k) => k + 1);
    },
    [resetContent, setBlocked]
  );

  const clearActiveNote = useCallback(() => {
    sessionRef.current += 1;
    lastSavedBodyRef.current = '';
    unansweredSaveRef.current = null;
    deletedPathRef.current = null;
    activeNotePathRef.current = null;
    setActiveNotePath(null);
    setActiveNoteName('');
    resetContent('');
    baseMtimeRef.current = undefined;
    setBlocked(null);
    setSaveErrorCount(0);
    setNoteSessionKey((k) => k + 1);
  }, [resetContent, setBlocked]);

  /** Fetches a note to show; null when it failed (toast shown) or a newer load replaced it. */
  const fetchNoteToShow = useCallback(
    async (notePath: string): Promise<{ data: NoteContent; signal: AbortSignal } | null> => {
      loadAbortRef.current?.abort();
      const controller = new AbortController();
      loadAbortRef.current = controller;

      try {
        const data = await getNote(notePath, controller.signal);
        if (controller.signal.aborted) return null;
        return { data, signal: controller.signal };
      } catch (err) {
        if ((err as Error).name === 'AbortError') return null;
        showToast(t().loadNoteFailed((err as Error).message));
        return null;
      }
    },
    [showToast]
  );

  const loadNoteByPath = useCallback(
    async (notePath: string): Promise<boolean> => {
      const loaded = await fetchNoteToShow(notePath);
      if (!loaded) return false;
      showLoadedNote(loaded.data);
      return true;
    },
    [fetchNoteToShow, showLoadedNote]
  );

  // Runs after ChatPanel's own note-switch effect (parent effects run after child
  // effects), so a mid-answer history it just wrote for a deleted note is removed too.
  useEffect(() => {
    const pending = afterSwitchRef.current.splice(0);
    for (const fn of pending) fn();
  }, [noteSessionKey]);

  const refreshStats = useCallback(async () => {
    try {
      const s = await getLibraryStats();
      setLibraryStats(s);
    } catch {
      // ignore non-critical stats refresh errors
    }
  }, []);

  const fetchNoteList = useCallback(async () => {
    const info = await listNotesInfo();
    setNotes(info.notes);
    setNotesTruncated(info.truncated);
    if (info.truncated && !notesTruncatedRef.current) {
      showToast(t().tooManyNotes);
    }
    notesTruncatedRef.current = info.truncated;
    return info.notes;
  }, [showToast]);

  const refreshNotes = useCallback(
    async (selectFirstIfEmpty = false) => {
      const [list, folderList, statsData] = await Promise.all([
        fetchNoteList(),
        listFolders(),
        getLibraryStats().catch(() => null),
      ]);
      setFolders(folderList);
      if (statsData) setLibraryStats(statsData);
      if (selectFirstIfEmpty && list.length > 0) {
        await loadNoteByPath(list[0].path);
      }
    },
    [fetchNoteList, loadNoteByPath]
  );

  // Initial load: settings and notes load separately, so one failing doesn't block the other
  useEffect(() => {
    getSettings()
      .then(applyLoadedSettings)
      .catch((err) => showToast(t().loadSettingsFailed((err as Error).message)));

    (async () => {
      try {
        await refreshNotes(true);
      } catch (err) {
        showToast(t().loadNoteListFailed((err as Error).message));
      }
    })();

    return () => {
      loadAbortRef.current?.abort();
      clearAutoSaveTimer();
      clearDirtyCheck();
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const askConflict = useCallback(
    () =>
      new Promise<ConflictChoice>((resolve) => {
        // A second conflict while the dialog is open: settle the earlier wait
        // first so the save that started it never hangs.
        conflictResolveRef.current?.('cancel');
        conflictResolveRef.current = resolve;
        setConflictOpen(true);
      }),
    []
  );

  const resolveConflict = useCallback((choice: ConflictChoice) => {
    setConflictOpen(false);
    const resolve = conflictResolveRef.current;
    conflictResolveRef.current = null;
    resolve?.(choice);
  }, []);

  /**
   * Saves the open note through the save queue (one save at a time, in order).
   * 'saved': the note on disk now matches what was sent. 'skipped': nothing to
   * save, or the open note changed before this save's turn. 'failed': tried and failed.
   */
  const handleSaveNote = useCallback(
    async (overrideContent?: string, options: SaveOptions = {}): Promise<SaveResult> => {
      if (!activeNotePathRef.current) return 'skipped';
      clearAutoSaveTimer();
      const session = sessionRef.current;

      let failure: unknown = null;
      let failedPath = '';
      const result = await saveQueue.enqueue(async (): Promise<SaveResult> => {
        // Read the path at our turn: a rename/move that ran before us changed it.
        // (A rename/move/delete is itself a queue job, so none runs during this one.)
        const targetPath = activeNotePathRef.current;
        if (!targetPath || sessionRef.current !== session) return 'skipped';
        if (deletedPathRef.current === targetPath) return 'skipped';
        // A conflict is waiting for the user: don't stack a second dialog or toast.
        if (conflictResolveRef.current) return 'skipped';
        if (!options.manual && autosaveBlockedRef.current === targetPath) return 'skipped';
        if (options.manual) setBlocked(null);

        // An earlier save got no answer (timeout). If it did land, take the file's
        // new time as our base so this save is not reported as a conflict.
        // Returns true when it landed (the check is then done).
        const adoptIfLanded = async (): Promise<boolean> => {
          const unanswered = unansweredSaveRef.current;
          if (!unanswered || unanswered.path !== targetPath) return false;
          try {
            const onDisk = await getNote(targetPath);
            if (sessionRef.current !== session) return false;
            const landed = adoptLandedSave(unanswered, targetPath, onDisk);
            if (!landed) return false;
            baseMtimeRef.current = landed.baseMtime;
            lastSavedBodyRef.current = landed.lastSavedBody;
            unansweredSaveRef.current = null;
            return true;
          } catch {
            return false; // keep the check for next time; the save reports its own error
          }
        };
        await adoptIfLanded();
        if (sessionRef.current !== session) return 'skipped';

        const body = overrideContent ?? contentRef.current;
        if (!options.force && body === lastSavedBodyRef.current) {
          markSaved(body);
          setSaveErrorCount(0);
          return 'skipped';
        }

        setIsSaving(true);
        try {
          const put = () =>
            saveNote(targetPath, body, { baseMtime: baseMtimeRef.current, force: options.force });
          let saved;
          try {
            saved = await put();
          } catch (err) {
            // The unanswered save may have landed after our check: not a real conflict.
            if (getErrorStatus(err) !== 409 || !(await adoptIfLanded())) throw err;
            saved = await put();
          }
          if (sessionRef.current === session) {
            if (typeof saved?.mtime === 'number') baseMtimeRef.current = saved.mtime;
            lastSavedBodyRef.current = body;
            if (unansweredSaveRef.current?.path === targetPath) unansweredSaveRef.current = null;
            markSaved(body);
            setSaveErrorCount(0);
          }
          void refreshStats();
          return 'saved';
        } catch (err) {
          failure = err;
          failedPath = targetPath;
          // No answer (status 0): the write may still have reached the disk.
          if (getErrorStatus(err) === 0 && sessionRef.current === session) {
            unansweredSaveRef.current = { path: targetPath, body };
          }
          return 'failed';
        } finally {
          setIsSaving(false);
        }
      });

      if (result !== 'failed') return result;
      const status = getErrorStatus(failure);
      const message = (failure as Error).message || t().unknownError;

      if (status === 409) {
        setBlocked(failedPath);
        const choice = await askConflict();
        if (sessionRef.current !== session) return 'skipped';
        if (choice === 'overwrite') {
          return handleSaveNote(undefined, { force: true, manual: true });
        }
        if (choice === 'reload') {
          return (await loadNoteByPath(failedPath)) ? 'saved' : 'failed';
        }
        showToast(t().notSavedRetryToast);
        return 'failed';
      }
      if (status === 404) {
        setBlocked(failedPath);
        showToast(
          t().noteFileMissing
        );
        return 'failed';
      }
      if (options.manual || saveErrorCountRef.current === 0) {
        // 503 (settings busy) and 401 (relaunch) already say what to do.
        showToast(
          status === 503 || status === 401
            ? t().saveFailed(message)
            : t().saveFailedRetrying(message)
        );
      }
      setSaveErrorCount((c) => c + 1);
      return 'failed';
    },
    [askConflict, clearAutoSaveTimer, loadNoteByPath, markSaved, refreshStats, saveQueue, setBlocked, showToast]
  );

  // Debounced auto-save, with growing waits after failures (2s, 4s, 8s ... 30s)
  useEffect(() => {
    clearAutoSaveTimer();
    if (!activeNotePath || !isDirty || conflictOpen) return;
    const delay =
      saveErrorCount === 0 ? 1200 : Math.min(30000, 2000 * 2 ** Math.min(saveErrorCount - 1, 4));
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      const path = activeNotePathRef.current;
      if (!path || autosaveBlockedRef.current === path || pathOpRef.current === path) return;
      void handleSaveNote();
    }, delay);
    return clearAutoSaveTimer;
  }, [activeNotePath, isDirty, content, saveErrorCount, autosaveNudge, conflictOpen, handleSaveNote, clearAutoSaveTimer]);

  // Check in with the server so it knows the window is open; it stops by itself a few
  // minutes after the window is closed (there is no console window to close on Windows).
  useEffect(() => {
    let failures = 0;
    const ping = () => {
      fetch('/api/health', { cache: 'no-store', headers: { 'X-MTL-Heartbeat': '1' } })
        .then((res) => {
          if (!res.ok) throw new Error(String(res.status));
          failures = 0;
          setServerGone(false);
        })
        .catch(() => {
          failures += 1;
          if (failures >= 2) setServerGone(true);
        });
    };
    ping();
    const timer = setInterval(ping, 30_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') ping();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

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

  /**
   * Saves pending edits before leaving the open note. Only a save that really
   * failed asks whether to leave anyway ('skipped' never asks).
   * 'stay': the user wants to stay; 'discard': leave without saving.
   */
  const saveBeforeLeave = useCallback(async (): Promise<LeaveResult> => {
    clearAutoSaveTimer();
    if (!hasUnsavedEdits()) {
      await saveQueue.idle();
      return 'ok';
    }
    const result = await handleSaveNote(undefined, { manual: true });
    // Skipped (e.g. a conflict dialog is waiting) while this note still has
    // unsaved text: don't leave, or that text would be dropped.
    if (result === 'skipped' && hasUnsavedEdits()) return 'stay';
    if (result !== 'failed') return 'ok';
    return window.confirm(t().confirmDiscardAfterSaveFail) ? 'discard' : 'stay';
  }, [clearAutoSaveTimer, handleSaveNote, hasUnsavedEdits, saveQueue]);

  /** Returns false when the user wants to stay on the open note. */
  const ensureSavedBeforeLeave = useCallback(
    async (): Promise<boolean> => (await saveBeforeLeave()) !== 'stay',
    [saveBeforeLeave]
  );

  const handleSelectNote = useCallback(
    async (nextPath: string): Promise<boolean> => {
      if (nextPath === activeNotePathRef.current) {
        setMobileTab('note');
        return true;
      }
      const session = sessionRef.current;
      // Saves, loads, then keeps saving any typing done meanwhile before switching.
      const ok = await switchNote({
        save: saveBeforeLeave,
        fetch: () => fetchNoteToShow(nextPath),
        isSameNote: () => sessionRef.current === session,
        hasUnsavedEdits,
        currentText: () => contentRef.current,
        show: showLoadedNote,
      });
      if (ok) setMobileTab('note');
      return ok;
    },
    [fetchNoteToShow, hasUnsavedEdits, saveBeforeLeave, showLoadedNote]
  );

  const handleCreateNote = useCallback(
    async (name: string) => {
      try {
        if (!(await ensureSavedBeforeLeave())) return;
        const created = await createNote(name);
        showLoadedNote(created);
        await refreshNotes(false);
        setMobileTab('note');
        showToast(t().noteCreated(created.name));
      } catch (err) {
        showToast(t().createFailed((err as Error).message));
      }
    },
    [ensureSavedBeforeLeave, refreshNotes, showLoadedNote, showToast]
  );

  /** Runs a rename/move/delete on `path` with saves to that path paused. */
  const withPathOp = useCallback(
    async <T,>(path: string, fn: () => Promise<T>): Promise<T> => {
      pathOpRef.current = path;
      try {
        return await fn();
      } finally {
        if (pathOpRef.current === path) pathOpRef.current = null;
        setAutosaveNudge((n) => n + 1);
      }
    },
    []
  );

  const handleDeleteNote = useCallback(
    async (notePath: string) => {
      try {
        const isActive = activeNotePathRef.current === notePath;
        if (isActive) {
          // Save first so the copy kept in the trash has the latest text
          clearAutoSaveTimer();
          if (hasUnsavedEdits()) await handleSaveNote(undefined, { manual: true });
        }
        // Claim the queue: no save can run between our turn and the delete.
        const deleted = await saveQueue.enqueue(() =>
          withPathOp(notePath, async () => {
            const res = await deleteNote(notePath);
            // Saves queued behind us for the deleted note have nothing to save to.
            if (activeNotePathRef.current === notePath) {
              sessionRef.current += 1;
              deletedPathRef.current = notePath;
            }
            return res;
          })
        );
        removeChatHistory(notePath);
        // The chat panel may write a mid-answer history for this note when it
        // switches away; remove that again once the next note is shown.
        if (activeNotePathRef.current === notePath) {
          afterSwitchRef.current.push(() => removeChatHistory(notePath));
        }
        // The note is gone: if the list can't be read, close it rather than leave it open.
        const [nextList, statsData] = await Promise.all([
          fetchNoteList().catch(() => [] as NoteSummary[]),
          getLibraryStats().catch(() => null),
        ]);
        if (statsData) setLibraryStats(statsData);
        if (activeNotePathRef.current === notePath) {
          if (nextList.length > 0) {
            const ok = await loadNoteByPath(nextList[0].path);
            if (!ok) clearActiveNote();
          } else {
            clearActiveNote();
          }
        }
        // The crash screen must not offer the text of a note that is now in the trash.
        forgetLastNote((p) => p === notePath);
        showToast(
          deleted?.moved_to_trash
            ? t().noteDeletedToTrash
            : t().noteDeleted
        );
      } catch (err) {
        showToast(t().deleteFailed((err as Error).message));
      }
    },
    [clearActiveNote, clearAutoSaveTimer, fetchNoteList, handleSaveNote, hasUnsavedEdits, loadNoteByPath, saveQueue, showToast, withPathOp]
  );

  const handleCreateFolder = useCallback(
    async (folderPath: string) => {
      try {
        await createFolder(folderPath);
        await refreshNotes(false);
        showToast(t().folderCreated(folderPath));
      } catch (err) {
        showToast(t().folderCreateFailed((err as Error).message));
      }
    },
    [refreshNotes, showToast]
  );

  const handleDeleteFolder = useCallback(
    async (folderPath: string, hasChildren: boolean) => {
      const msg = hasChildren
        ? t().confirmDeleteFolderWithNotes(folderPath)
        : t().confirmDeleteFolder(folderPath);
      if (!window.confirm(msg)) return;
      const activeAtStart = activeNotePathRef.current;
      const affectsActive = Boolean(
        activeAtStart &&
          (activeAtStart === folderPath || activeAtStart.startsWith(`${folderPath}/`))
      );
      try {
        if (affectsActive) {
          clearAutoSaveTimer();
          if (hasUnsavedEdits()) await handleSaveNote(undefined, { manual: true });
        }
        const deleted = await saveQueue.enqueue(() =>
          withPathOp(affectsActive && activeAtStart ? activeAtStart : folderPath, async () => {
            const res = await deleteFolder(folderPath, hasChildren);
            if (affectsActive && activeAtStart && activeNotePathRef.current === activeAtStart) {
              sessionRef.current += 1;
              deletedPathRef.current = activeAtStart;
            }
            return res;
          })
        );
        removeFolderChatHistory(folderPath);
        if (affectsActive && activeNotePathRef.current === activeAtStart) {
          afterSwitchRef.current.push(() => removeFolderChatHistory(folderPath));
        }
        const [nextNotes, nextFolders, statsData] = await Promise.all([
          fetchNoteList().catch(() => [] as NoteSummary[]),
          listFolders().catch(() => null),
          getLibraryStats().catch(() => null),
        ]);
        if (nextFolders) setFolders(nextFolders);
        if (statsData) setLibraryStats(statsData);
        if (affectsActive && activeNotePathRef.current === activeAtStart) {
          if (nextNotes.length > 0) {
            const ok = await loadNoteByPath(nextNotes[0].path);
            if (!ok) clearActiveNote();
          } else {
            clearActiveNote();
          }
        }
        forgetLastNote((p) => p === folderPath || p.startsWith(`${folderPath}/`));
        showToast(
          deleted?.moved_to_trash
            ? t().folderDeletedToTrash(folderPath)
            : t().folderDeleted(folderPath)
        );
      } catch (err) {
        showToast(t().folderDeleteFailed((err as Error).message));
      }
    },
    [clearActiveNote, clearAutoSaveTimer, fetchNoteList, handleSaveNote, hasUnsavedEdits, loadNoteByPath, saveQueue, showToast, withPathOp]
  );

  /** Shared by rename and move: keeps the editor, undo history and unsaved edits. */
  const renameOrMove = useCallback(
    async (oldPath: string, target: string): Promise<NoteContent> => {
      const isActive = activeNotePathRef.current === oldPath;
      if (isActive) {
        clearAutoSaveTimer();
        // Try to save first; if it fails the edits stay on screen and are saved to the new place.
        if (hasUnsavedEdits()) await handleSaveNote(undefined, { manual: true });
      }
      // Claim the queue: saves queued after this go to the new path.
      return saveQueue.enqueue(() => withPathOp(oldPath, async () => {
        const renamed = await renameNote(oldPath, target);
        reportChatSave(migrateChatHistory(oldPath, renamed.path), showToast);
        if (unansweredSaveRef.current?.path === oldPath) {
          unansweredSaveRef.current = { ...unansweredSaveRef.current, path: renamed.path };
        }
        if (activeNotePathRef.current === oldPath) {
          // Switch right away so the next save goes to the new file
          activeNotePathRef.current = renamed.path;
          setActiveNotePath(renamed.path);
          setActiveNoteName(renamed.name);
          if (autosaveBlockedRef.current === oldPath) setBlocked(renamed.path);
        }
        return renamed;
      }));
    },
    [clearAutoSaveTimer, handleSaveNote, hasUnsavedEdits, saveQueue, setBlocked, showToast, withPathOp]
  );

  const handleRenameNote = useCallback(
    async (oldPath: string, newName: string) => {
      try {
        const renamed = await renameOrMove(oldPath, newName);
        await refreshNotes(false).catch(() => undefined);
        showToast(t().noteRenamed(renamed.name));
      } catch (err) {
        showToast(t().renameFailed((err as Error).message));
      }
    },
    [refreshNotes, renameOrMove, showToast]
  );

  const handleMoveNote = useCallback(
    async (notePath: string, targetFolder: string) => {
      const fileName = notePath.includes('/')
        ? notePath.slice(notePath.lastIndexOf('/') + 1)
        : notePath;
      const newPath = targetFolder ? `${targetFolder}/${fileName}` : fileName;
      if (newPath === notePath) return;

      try {
        const moved = await renameOrMove(notePath, newPath);
        await refreshNotes(false).catch(() => undefined);
        showToast(
          targetFolder
            ? t().noteMovedToFolder(moved.name, targetFolder)
            : t().noteMovedToRoot(moved.name)
        );
      } catch (err) {
        showToast(t().moveFailed((err as Error).message));
      }
    },
    [refreshNotes, renameOrMove, showToast]
  );

  const notePaths = useMemo(() => notes.map((n) => n.path), [notes]);
  const notePathsRef = useRef(notePaths);
  notePathsRef.current = notePaths;
  /** A [[link]] in the preview: open the note it means, or offer to create it. */
  const handleOpenWikiLink = useCallback(
    (target: string) => {
      const from = activeNotePathRef.current;
      const path = resolveWikiTarget(target, from, notePathsRef.current);
      if (path) {
        void handleSelectNote(path);
        return;
      }
      const name = parseWikiTarget(target).target;
      if (!name || !window.confirm(t().wikiCreateConfirm(name))) return;
      void handleCreateNote(newNotePathFor(target, from));
    },
    [handleCreateNote, handleSelectNote]
  );

  const handleJumpToSearchMatch = useCallback(
    async (match: SearchMatch) => {
      const ok = await handleSelectNote(match.path);
      if (!ok) return;
      setJumpTarget({ id: '', level: 1, text: match.snippet, line: match.line });
    },
    [handleSelectNote]
  );

  // Links feature: every note's [[links]], fetched again when the note list changes or after a save.
  const linksRefreshKey = useMemo(() => [notes, savedTick], [notes, savedTick]);
  const noteLinks = useNoteLinks(linksOn, linksRefreshKey);
  const backlinks = useMemo(
    () => (linksOn && activeNotePath ? backlinksFor(activeNotePath, noteLinks.data, notePaths) : null),
    [linksOn, activeNotePath, noteLinks.data, notePaths]
  );
  const [graphOpen, setGraphOpen] = useState(false);
  const handleOpenBacklink = useCallback(
    (b: Backlink) => {
      const name = b.path.slice(b.path.lastIndexOf('/') + 1).replace(/\.md$/i, '');
      void handleJumpToSearchMatch({ path: b.path, name, line: b.line, snippet: b.snippet });
    },
    [handleJumpToSearchMatch]
  );
  const handleOpenGraph = useCallback(() => {
    noteLinks.reload();
    setGraphOpen(true);
  }, [noteLinks.reload]);

  const appendAndSave = useCallback(
    async (snippet: string) => {
      const { markdown: next, usedSpot } = insertAtDropSpot(contentRef.current, snippet);
      updateContent(next);
      const result = await handleSaveNote(next);
      const msgs = t();
      showToast(
        usedSpot
          ? result === 'saved' ? msgs.droppedSaved : msgs.droppedUnsaved
          : result === 'saved' ? msgs.appendedSaved : msgs.appendedUnsaved
      );
    },
    [handleSaveNote, showToast, updateContent]
  );

  /** False (with a notice) when no note is open; otherwise inserts and saves in the background. */
  const handleAppendToNote = useCallback(
    (snippet: string): boolean => {
      if (!activeNotePathRef.current) {
        showToast(t().selectNoteFirst);
        return false;
      }
      void appendAndSave(snippet);
      return true;
    },
    [appendAndSave, showToast]
  );

  const handleApplyFollowUp = useCallback(
    async (question: string, answer: string, mode: InsertMode) => {
      if (!followUpSelection) return;
      if (mode === 'drop_spot') {
        const dropped = applyDropSpotAnswer(contentRef.current, answer);
        updateContent(dropped.markdown);
        setFollowUpSelection(null);
        const savedAt = await handleSaveNote(dropped.markdown);
        const msgs = t();
        const ok = savedAt === 'saved';
        showToast(
          dropped.usedSpot
            ? ok ? msgs.droppedSaved : msgs.droppedUnsaved
            : ok ? msgs.followUpEndDone : msgs.followUpEndUnsaved
        );
        return;
      }
      let result = applyFollowUpToMarkdown(
        contentRef.current,
        followUpSelection,
        question,
        answer,
        mode
      );
      if (!result.located) {
        const append = window.confirm(
          t().followUpNotFoundConfirm
        );
        if (!append) {
          showToast(t().followUpNotInserted);
          return; // keep the dialog open so the answer isn't lost
        }
        result = applyFollowUpToMarkdown(
          contentRef.current,
          followUpSelection,
          question,
          answer,
          mode,
          { appendIfNotFound: true }
        );
      }
      updateContent(result.updatedMarkdown);
      setFollowUpSelection(null);
      const saved = await handleSaveNote(result.updatedMarkdown);
      const ok = saved === 'saved';
      const msgs = t();
      showToast(
        mode === 'footnote'
          ? (ok ? msgs.footnoteAdded : msgs.footnoteAddedUnsaved)(result.footnoteNumber as number)
          : result.located
            ? ok ? msgs.followUpBelowDone : msgs.followUpBelowUnsaved
            : ok ? msgs.followUpEndDone : msgs.followUpEndUnsaved
      );
    },
    [followUpSelection, handleSaveNote, showToast, updateContent]
  );

  const handleRefreshNotes = useCallback(() => {
    refreshNotes(false).catch((err) =>
      showToast(t().loadNoteListFailed((err as Error).message))
    );
  }, [refreshNotes, showToast]);

  const handleJumpToHeading = useCallback((item: TocItem) => {
    setJumpTarget({ ...item });
    setMobileTab('note');
  }, []);

  const handleCreateFirstNote = useCallback(() => {
    void handleCreateNote(t().newNoteName);
  }, [handleCreateNote]);

  const handleSaveCurrent = useCallback(() => {
    void handleSaveNote(undefined, { manual: true });
  }, [handleSaveNote]);

  // null until the follow-up dialog is on screen; then whether it holds an answer.
  const followUpShownRef = useRef<{ hasAnswer: boolean } | null>(null);
  const handleFollowUpShownState = useCallback((state: { hasAnswer: boolean }) => {
    followUpShownRef.current = state;
  }, []);
  const handleFollowUpCrash = useCallback(() => {
    FollowUpModal.retryAfterFailure();
    const shown = followUpShownRef.current;
    followUpShownRef.current = null;
    setFollowUpSelection(null);
    if (!shown) {
      // Never got on screen (e.g. its code could not be loaded).
      showToast(t().followUpOpenFailed);
      return;
    }
    // The note itself is untouched; only the dialog's own unsent answer is lost.
    showToast(
      shown.hasAnswer
        ? t().followUpCrashedLost
        : t().followUpCrashed
    );
  }, [showToast]);

  const handleAskFollowUp = useCallback((selection: FollowUpSelection) => {
    followUpShownRef.current = null;
    setFollowUpSelection(selection);
  }, []);

  openNoteForPluginRef.current = async (path) => {
    await handleSelectNote(path);
  };
  refreshNotesForPluginRef.current = async () => {
    await refreshNotes(false);
  };

  const handleOpenSettings = useCallback(async () => {
    if (!settings) {
      try {
        applyLoadedSettings(await getSettings());
      } catch (err) {
        showToast(t().settingsLoadFailedDefaults((err as Error).message));
      }
    }
    setShowSettings(true);
  }, [applyLoadedSettings, settings, showToast]);

  const getNoteContent = useCallback(() => stripDropSpots(contentRef.current), []);
  const getHasDropSpot = useCallback(() => hasDropSpot(contentRef.current), []);

  const activeModel = settings?.model || 'gemini/gemini-2.5-flash';

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
      {/* Top Navbar */}
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-slate-800 bg-slate-900 px-3.5">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setShowLeftPane((v) => !v)}
            title={tr.toggleSidebarTitle}
            className="hidden rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 md:inline-flex"
          >
            <PanelLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setShowAbout(true)}
            title={tr.aboutTitle}
            className="flex items-center gap-2.5 rounded-lg px-1.5 py-1 text-left transition hover:bg-slate-800/70"
          >
            <img
              src={logo192}
              alt="My Tiny Library"
              className="h-7 w-7 rounded-md object-cover shadow-sm ring-1 ring-slate-700/60"
            />
            <span className="text-sm font-bold tracking-tight text-slate-100">
              My Tiny <span className="text-indigo-400">Library</span>
            </span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <div ref={attachHeaderSlot} className="flex shrink-0 items-center" />
          <LibraryRankBadge stats={libraryStats} />
          <button
            type="button"
            onClick={() => setLang(lang === 'ko' ? 'en' : 'ko')}
            title={tr.langToggleTitle}
            aria-label={tr.langToggleAria}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-400 transition hover:border-indigo-500 hover:text-white"
          >
            <span className={lang === 'ko' ? 'font-bold text-indigo-400' : ''}>한</span>
            <span>/</span>
            <span className={lang === 'en' ? 'font-bold text-indigo-400' : ''}>EN</span>
          </button>
          <button
            type="button"
            onClick={handleOpenSettings}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-indigo-500 hover:text-white"
          >
            <Settings className="h-3.5 w-3.5 text-indigo-400" />
            <span className="hidden sm:inline">{tr.settingsButton}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowRightPane((v) => !v)}
            title={tr.toggleChatTitle}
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
          <ErrorBoundary fallback={panelFallback}>
          <Sidebar
            notes={notes}
            folders={folders}
            activeNotePath={activeNotePath}
            toc={toc}
            notesDir={settings?.notes_dir || ''}
            notesTruncated={notesTruncated}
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
          </ErrorBoundary>
        </div>

        {/* Center Markdown Workspace */}
        <div
          className={`${
            mobileTab === 'note' ? 'flex' : 'hidden'
          } min-w-0 flex-1 md:flex`}
        >
          <ErrorBoundary
            title={tr.noteRenderFailedTitle}
            description={tr.noteRenderFailedDesc}
            resetKey={activeNotePath}
            onError={retryEditorLoad}
          >
            <NoteWorkspace
              notePath={activeNotePath}
              editorKey={noteSessionKey}
              saveProblem={
                saveBlocked
                  ? tr.saveProblemBlocked
                  : saveErrorCount > 0
                    ? tr.saveProblemRetrying
                    : null
              }
              noteName={activeNoteName}
              content={content}
              isDirty={isDirty}
              isSaving={isSaving}
              jumpTarget={jumpTarget}
              toc={toc}
              tocSource={deferredContent}
              onChangeContent={updateContent}
              onSave={handleSaveCurrent}
              onAskFollowUp={handleAskFollowUp}
              onCreateFirstNote={handleCreateFirstNote}
              onNotify={showToast}
              wikiLinks={linksOn}
              onOpenWikiLink={handleOpenWikiLink}
              notePaths={notePaths}
              backlinks={backlinks}
              backlinksTruncated={noteLinks.truncated}
              onOpenBacklink={handleOpenBacklink}
              onOpenGraph={handleOpenGraph}
              pluginSlot={pluginSlots.topBar}
              onReloadLinks={noteLinks.reload}
            />
          </ErrorBoundary>
        </div>

        {/* Right AI Chat Panel */}
        <div
          className={`${
            mobileTab === 'chat' ? 'flex w-full' : 'hidden'
          } ${showRightPane ? 'md:flex md:w-[360px] lg:w-[420px]' : 'md:hidden'} shrink-0`}
        >
          <ErrorBoundary fallback={panelFallback}>
          <ChatPanel
            activeModel={activeModel}
            settings={settings ?? FALLBACK_SETTINGS}
            settingsLoaded={settings !== null}
            onToast={showToast}
            notePath={activeNotePath}
            noteSessionKey={noteSessionKey}
            noteTitle={activeNoteName}
            getNoteContent={getNoteContent}
            onAppendToNote={handleAppendToNote}
            getHasDropSpot={getHasDropSpot}
            onOpenSettings={handleOpenSettings}
          />
          </ErrorBoundary>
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
          {tr.tabSidebar}
        </button>
        <button
          type="button"
          onClick={() => setMobileTab('note')}
          className={`flex flex-col items-center gap-0.5 text-[10px] ${
            mobileTab === 'note' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <FileText className="h-4 w-4" />
          {tr.tabNote}
        </button>
        <button
          type="button"
          onClick={() => setMobileTab('chat')}
          className={`flex flex-col items-center gap-0.5 text-[10px] ${
            mobileTab === 'chat' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <MessageSquare className="h-4 w-4" />
          {tr.tabChat}
        </button>
      </nav>

      {/* Follow-up Modal (Lazy-loaded) */}
      {followUpSelection && (
        <ErrorBoundary
          fallback={() => null}
          onError={handleFollowUpCrash}
        >
        <Suspense fallback={null}>
          <FollowUpModal
            selectedText={stripDropSpots(followUpSelection.text)}
            surroundingContext={stripDropSpots(findSurroundingContext(content, followUpSelection))}
            hasDropSpot={noteHasDropSpot}
            noteTitle={activeNoteName}
            activeModel={activeModel}
            settings={settings ?? FALLBACK_SETTINGS}
            settingsLoaded={settings !== null}
            onToast={showToast}
            onClose={() => setFollowUpSelection(null)}
            onApply={handleApplyFollowUp}
            onShownState={handleFollowUpShownState}
          />
        </Suspense>
        </ErrorBoundary>
      )}

      {/* About Modal */}
      {showAbout && <AboutModal onClose={() => setShowAbout(false)} />}

      {/* Note links graph (Lazy-loaded; links feature) */}
      {graphOpen && linksOn && (
        <ErrorBoundary
          fallback={() => null}
          onError={() => { GraphModal.retryAfterFailure(); setGraphOpen(false); showToast(t().graphOpenFailed); }}
        >
          <Suspense fallback={null}>
            <GraphModal
              links={noteLinks.data}
              notePaths={notePaths}
              currentPath={activeNotePath}
              onOpenNote={(path) => void handleSelectNote(path)}
              onClose={() => setGraphOpen(false)}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* Settings Modal (Lazy-loaded) */}
      {showSettings && (
        <ErrorBoundary
          fallback={() => null}
          onError={() => { SettingsModal.retryAfterFailure(); setShowSettings(false); showToast(t().settingsOpenFailed); }}
        >
        <Suspense fallback={null}>
          <SettingsModal
            settings={settings ?? FALLBACK_SETTINGS}
            readOnly={!settings}
            onClose={() => setShowSettings(false)}
            onBeforeNotesDirChange={ensureSavedBeforeLeave}
            onSaved={async (updated) => {
              const dirChanged = (settings?.notes_dir ?? '') !== updated.notes_dir;
              setSettings(updated);
              try {
                if (dirChanged) {
                  clearAutoSaveTimer();
                  clearActiveNote();
                  await refreshNotes(true);
                } else {
                  await refreshNotes(!activeNotePathRef.current);
                }
              } catch (err) {
                showToast(t().loadNoteListFailed((err as Error).message));
                return;
              }
              showToast(t().settingsSaved(updated.model));
            }}
          />
        </Suspense>
        </ErrorBoundary>
      )}

      {/* Save conflict dialog */}
      {conflictOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-xl border border-amber-500/40 bg-slate-900 p-5 shadow-2xl">
            <h2 className="mb-2 text-sm font-semibold text-amber-300">
              {tr.conflictTitle}
            </h2>
            <p className="mb-4 text-xs leading-relaxed text-slate-300">
              {tr.conflictBody(activeNoteName)}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => resolveConflict('cancel')}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-400 hover:bg-slate-800"
              >
                {tr.conflictLater}
              </button>
              <button
                type="button"
                onClick={() => resolveConflict('reload')}
                className="rounded-lg border border-slate-600 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                {tr.conflictReload}
              </button>
              <button
                type="button"
                onClick={() => resolveConflict('overwrite')}
                className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500"
              >
                {tr.conflictOverwrite}
              </button>
            </div>
          </div>
        </div>
      )}

      {serverGone && (
        <div className="fixed inset-x-0 top-0 z-[60] bg-rose-700 px-4 py-2 text-center text-sm font-medium text-white shadow-lg">
          {tr.serverGone}
        </div>
      )}

      {/* Sticky notice: stays until closed, above the ordinary toast */}
      {stickyNotice && (
        <div
          role="alert"
          className="fixed bottom-28 left-1/2 z-50 flex max-w-[90vw] -translate-x-1/2 items-start gap-3 rounded-xl border border-amber-500/50 bg-slate-900/95 px-4 py-2.5 text-xs font-medium text-slate-100 shadow-2xl md:bottom-16"
        >
          <span className="break-all">{stickyNotice}</span>
          <button
            type="button"
            onClick={() => setStickyNotice(null)}
            className="shrink-0 rounded-md border border-slate-600 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
          >
            {tr.close}
          </button>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-16 left-1/2 z-50 -translate-x-1/2 rounded-full border border-indigo-500/40 bg-slate-900/95 px-4 py-2 text-xs font-medium text-slate-100 shadow-2xl md:bottom-5">
          {toast}
        </div>
      )}

      {/* Plugins' overlay layer (their own fixed-position elements) */}
      <div ref={attachOverlay} />
    </div>
  );
}
