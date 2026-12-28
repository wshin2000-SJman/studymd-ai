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
  getErrorBody,
  getErrorStatus,
  getSyncStatus,
  triggerSyncNow,
  getLibraryStats,
  getNote,
  getNoteMeta,
  getSettings,
  listFolders,
  listNotesInfo,
  renameNote,
  recreateNotesFolder,
  restoreHistoryVersion,
  saveNote,
  setHistoryWarningHandler,
  setRelaunchGuard,
  openPresence,
  snapshotNote,
  type SaveReason,
  listDrafts,
  putDraftKeepalive,
  serverDraftStore,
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
import { HistoryModal } from './components/HistoryModal';
import { TrashModal } from './components/TrashModal';
import { restoreVersionFlow } from './utils/historyRestore';
import { DraftRecoveryModal } from './components/DraftRecoveryModal';
import {
  DRAFT_INTERVAL_MS,
  DraftJournal,
  draftKey,
  findRecoverable,
  restoreIntoNote,
  saveAsNewNote,
  scanDrafts,
  type Draft,
  type Recoverable,
} from './utils/drafts';
import { idbDraftStore } from './utils/draftStoreIdb';
import { ErrorBoundary, panelFallback, TestCrash } from './components/ErrorBoundary';
import { reportClientError } from './utils/clientLog';
import {
  applyFollowUpToMarkdown,
  extractToc,
  findSurroundingContext,
  stableToc,
} from './utils/markdown';
import { SaveQueue, type SaveResult } from './utils/saveQueue';
import { Debouncer, LINKS_REFRESH_DEBOUNCE_MS, STATS_REFRESH_DEBOUNCE_MS } from './utils/debounce';
import { retriesAfterSaveFailure, tooBigToSave } from './utils/saveLimit';
import { SyncFailureWatch, outcomeOfError, outcomeOfSummary, type SyncNotice } from './utils/syncFailures';
import { Presence, browserPresenceLock } from './utils/presence';
import { PluginStartWatch, pluginsChanged, safeModeReason, withoutSafe, type SafeModeReason } from './utils/safeMode';
import { pluginStartStorage, sharePluginStartCount } from './utils/pluginStart';
import { adoptLandedSave, keepTextBeforeClosing, loadIfStillIdle, switchNote, type LeaveResult, type UnansweredSave } from './utils/noteSwitch';
import { applyDropSpotAnswer, hasDropSpot, insertAtDropSpot, stripDropSpots } from './utils/dropSpot';
import {
  copyNoteName,
  diskCheckAction,
  KeepBothError,
  keepBothKeepingText,
  notesFolderProblem,
  reloadKeepingText,
  toEditorText,
} from './utils/noteSafety';
import { useLinksFeature } from './utils/linksFeature';
import { backlinksFor, newNotePathFor, parseWikiTarget, resolveWikiTarget, type Backlink } from './utils/wikiLink';
import { resolveNoteLink } from './utils/noteLink';
import { useNoteLinks } from './utils/useNoteLinks';
import { lazyWithRetry } from './utils/lazyWithRetry';
import { voiceSettingsOrDefault } from './utils/voiceSettings';
import { forgetLastNote, setLastNote } from './utils/lastNote';
import { isHtmlPath } from './utils/htmlView';
import { useT, useLang } from './i18n/useT';
import { getLang, setLang, t } from './i18n/index';
import logo192 from './assets/logo-192.png';
import type {
  AppSettings,
  FollowUpSelection,
  InsertMode,
  LibraryStats,
  NoteContent,
  NotesFolderStatus,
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
const HtmlViewer = lazyWithRetry(() => import('./components/HtmlViewer'));

/** The workspace panel crashed: let both of its lazy parts (editor, HTML viewer) load again. */
function retryWorkspaceLoad(): void {
  retryEditorLoad();
  HtmlViewer.retryAfterFailure();
}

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

type ConflictChoice = 'overwrite' | 'reload' | 'keep' | 'cancel';

/** `dir/name.md` -> `name` (for messages). */
function noteNameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '');
}
/** `reason`: a plugin or AI write replacing the note (the server always keeps the old text). */
type SaveOptions = { force?: boolean; manual?: boolean; reason?: SaveReason };

/** localStorage for the plugin start count, or null when the browser blocks it. */
export default function App() {
  const lang = useLang();
  const tr = useT();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  // Markdown notes only: every note code path (editor, saving, drafts, links, stats) uses this.
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  // HTML files: listed in the sidebar and shown read-only in HtmlViewer, never as a note.
  const [htmlFiles, setHtmlFiles] = useState<NoteSummary[]>([]);
  const [htmlPath, setHtmlPath] = useState<string | null>(null);
  const htmlPathRef = useRef<string | null>(null);
  htmlPathRef.current = htmlPath;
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
  // The open note is over the server limit (5 MB): saves wait for the text to change (audit L8).
  const [saveTooBig, setSaveTooBig] = useState(false);
  const [saveBlocked, setSaveBlocked] = useState(false);
  const [autosaveNudge, setAutosaveNudge] = useState(0);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  // An important notice that stays until the user closes it (own slot: toasts never replace it).
  const [stickyNotice, setStickyNotice] = useState<string | null>(null);
  const [serverGone, setServerGone] = useState(false);
  // The open note's file is read-only: shown, never changed or saved.
  const [noteReadOnly, setNoteReadOnlyState] = useState(false);
  // While "Reload" / "Keep both" talks to the server, the editor takes no typing.
  const [editLocked, setEditLockedState] = useState(false);
  // Set while the notes folder is missing, unreadable or replaced by the default folder.
  const [notesFolder, setNotesFolder] = useState<NotesFolderStatus | null>(null);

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
  // Unsaved text journal (S-M6): IndexedDB first, then the server's drafts folder.
  const [journal] = useState(() => new DraftJournal([idbDraftStore, serverDraftStore], undefined, putDraftKeepalive));
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Drafts waiting for the recovery dialog (the first one is shown). */
  const [recovery, setRecovery] = useState<Recoverable[]>([]);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  /** The start-up draft check is done; from then on each opened note is checked too. */
  const recoveryReadyRef = useRef(false);
  const checkDraftsRef = useRef<(onlyPath?: string) => Promise<void>>(async () => {});
  /** A save got 404: offer "Save as a new note" for the text on screen. */
  const [noteGone, setNoteGone] = useState<{ path: string; name: string; rootId?: string } | null>(null);
  /** Drafts put off with "Later": not asked again this session, except when that note is opened. */
  const postponedRef = useRef<Set<string>>(new Set());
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
  // Content hash of the version we loaded/saved last; sent as base_hash (catches changes
  // that keep the same file time, e.g. on FAT32).
  const baseHashRef = useRef<string | undefined>(undefined);
  // Notes folder the open note was loaded from; a save into another folder is refused.
  const rootIdRef = useRef<string | undefined>(undefined);
  const readOnlyRef = useRef(false);
  const editLockedRef = useRef(false);
  const notesFolderRef = useRef<NotesFolderStatus | null>(null);
  notesFolderRef.current = notesFolder;
  // Autosave is paused for this path after a conflict or missing file, until a manual save.
  const autosaveBlockedRef = useRef<string | null>(null);
  // A rename/move/delete of this path is running: don't save to it meanwhile.
  const pathOpRef = useRef<string | null>(null);
  const saveErrorCountRef = useRef(0);
  const saveTooBigRef = useRef(false);
  const conflictResolveRef = useRef<((choice: ConflictChoice) => void) | null>(null);
  const notesTruncatedRef = useRef(false);

  activeNotePathRef.current = activeNotePath;
  const activeNoteNameRef = useRef(activeNoteName);
  activeNoteNameRef.current = activeNoteName;
  setLastNote(activeNotePath, content);
  saveErrorCountRef.current = saveErrorCount;
  saveTooBigRef.current = saveTooBig;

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

  /** The open note's text as a draft (null without a note or a known notes folder). */
  const currentDraft = useCallback((): Omit<Draft, 'savedAt' | 'textHash'> | null => {
    const path = activeNotePathRef.current;
    const rootId = rootIdRef.current;
    if (!path || !rootId) return null;
    return { rootId, path, text: contentRef.current, baseHash: baseHashRef.current };
  }, []);

  /**
   * Journals the open note's text now, if it has unsaved edits. `force` (after a failed save):
   * written even if this window wrote the same text before (another window may have deleted it).
   */
  const journalNow = useCallback((force = false) => {
    if (!hasUnsavedEdits()) return;
    const d = currentDraft();
    if (d) void journal.write(d, { force });
  }, [currentDraft, hasUnsavedEdits, journal]);

  /**
   * The draft of `path` with the text `kept` is no longer needed (`kept` is in history or in a
   * copy). Deletes only that text or texts this window wrote; another window's stays.
   */
  const dropDraft = useCallback(
    (path: string, kept: string): Promise<void> => {
      const rootId = rootIdRef.current;
      return rootId ? journal.remove(rootId, path, [kept]) : Promise.resolve();
    },
    [journal]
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
      .then(async (res) => {
        const store = pluginStartStorage();
        const any = res.plugins.some((p) => p.enabled && p.kind === 'web');
        if (!any) return;
        // S-L5: two starts in a row that never got past the plugins, or ?safe=1: plugins stay off.
        const reason = safeModeReason(window.location.search, store);
        if (reason) {
          setPluginSafeMode(reason);
          return;
        }
        const watch = new PluginStartWatch(store, (keepalive) => void sharePluginStartCount(store, keepalive));
        const onError = () => watch.error();
        const onLeave = () => watch.leave();
        window.addEventListener('error', onError);
        window.addEventListener('unhandledrejection', onError);
        window.addEventListener('pagehide', onLeave);
        watch.begin();
        // Also on the server, before any plugin code runs (a hang stops this page for good).
        await sharePluginStartCount(store);
        await loadPlugins(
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
                saveNote: (path, content, baseMtime) => saveNote(path, content, { baseMtime, reason: 'plugin' }),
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
            reportClientError(err, `plugin ${p.id} ${p.version} failed to start`);
            showToast(t().pluginLoadFailed(p.name[getLang()] || p.id));
          }
        );
        // Still running a while after the plugins loaded: this start counts as good.
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onError);
        watch.finish();
      })
      .catch(() => {});
  }, [pluginSlots, showToast]);

  const [pluginSafeMode, setPluginSafeMode] = useState<SafeModeReason | null>(null);
  /** "Turn back on" on the safe-mode banner: clear the count and start again with plugins. */
  const handleReenablePlugins = useCallback(async () => {
    const store = pluginStartStorage();
    pluginsChanged(store);
    await sharePluginStartCount(store);
    window.location.replace(withoutSafe(window.location.href));
  }, []);

  /** Stores settings fetched from the server; tells the user once if the server had to reset a corrupt file. */
  const applyLoadedSettings = useCallback(
    (loaded: AppSettings) => {
      setSettings(loaded);
      setNotesFolder(notesFolderProblem(loaded.notes_folder));
      const backup = loaded.settings_reset_backup;
      if (backup) {
        // Only some fields reset: say which. The whole file reset: the notes folder did too.
        const fields = loaded.settings_reset_fields ?? [];
        const base =
          fields.length > 0
            ? t().settingsPartialResetNotice(fields.join(', '), backup)
            : t().settingsResetNotice(backup);
        const notesDirReset = fields.length === 0 || fields.includes('notes_dir');
        setStickyNotice(base + (notesDirReset ? t().settingsResetNotesDirNote : ''));
      }
    },
    []
  );

  const setReadOnly = useCallback((on: boolean) => {
    readOnlyRef.current = on;
    setNoteReadOnlyState(on);
  }, []);

  const setEditLocked = useCallback((on: boolean) => {
    editLockedRef.current = on;
    setEditLockedState(on);
  }, []);

  /** A 503 that says the notes folder can't be used: show the banner. True if it did. */
  const showFolderProblemFrom = useCallback((err: unknown): boolean => {
    const folder = (getErrorBody(err) as { notes_folder?: NotesFolderStatus } | undefined)?.notes_folder;
    const problem = notesFolderProblem(folder);
    if (problem) setNotesFolder(problem);
    return problem !== null;
  }, []);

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
  // Bumped 5 s after the last save, so backlink counts pick up new [[links]] (one fetch per pause, S-L3).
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
      }, LINKS_REFRESH_DEBOUNCE_MS);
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
      // A read-only note never changes (checkbox clicks, AI inserts ...): say so instead.
      if (readOnlyRef.current) {
        showToast(t().readOnlyEditRefused);
        return;
      }
      if (editLockedRef.current) {
        showToast(t().editLockedBusy);
        return;
      }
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
    [clearDirtyCheck, showToast]
  );

  const setBlocked = useCallback((path: string | null) => {
    autosaveBlockedRef.current = path;
    setSaveBlocked(path !== null);
  }, []);

  /** A note is opened (by any path): kept text put off with "Later" is asked about again. */
  const askAgainWhenOpened = useCallback((path: string) => {
    for (const key of postponedRef.current) {
      if (key.slice(key.indexOf('\n') + 1) === path) postponedRef.current.delete(key);
    }
  }, []);

  /** Shows a freshly loaded note (a new editor session: undo history starts over). */
  const showLoadedNote = useCallback(
    (data: NoteContent) => {
      askAgainWhenOpened(data.path);
      htmlPathRef.current = null;
      setHtmlPath(null);
      sessionRef.current += 1;
      // The editor works with plain \n lines; the server puts the file's own back on save.
      const text = toEditorText(data.content);
      lastSavedBodyRef.current = text;
      unansweredSaveRef.current = null;
      deletedPathRef.current = null;
      activeNotePathRef.current = data.path;
      setActiveNotePath(data.path);
      setActiveNoteName(data.name);
      setReadOnly(data.read_only === true);
      resetContent(text);
      baseMtimeRef.current = typeof data.mtime === 'number' ? data.mtime : undefined;
      baseHashRef.current = data.hash;
      rootIdRef.current = data.root_id;
      setBlocked(null);
      setSaveErrorCount(0);
      setSaveTooBig(false);
      setNoteSessionKey((k) => k + 1);
    },
    [askAgainWhenOpened, resetContent, setBlocked, setReadOnly]
  );

  /** The open note changed on disk and has no unsaved edits: show the new text, same session. */
  const applyDiskVersion = useCallback(
    (data: NoteContent) => {
      const text = toEditorText(data.content);
      lastSavedBodyRef.current = text;
      baseMtimeRef.current = typeof data.mtime === 'number' ? data.mtime : undefined;
      baseHashRef.current = data.hash;
      setReadOnly(data.read_only === true);
      resetContent(text);
    },
    [resetContent, setReadOnly]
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
    baseHashRef.current = undefined;
    rootIdRef.current = undefined;
    setReadOnly(false);
    setBlocked(null);
    setSaveErrorCount(0);
    setSaveTooBig(false);
    setNoteSessionKey((k) => k + 1);
  }, [resetContent, setBlocked, setReadOnly]);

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
  // After saves the stats wait for a 30 s pause: each refresh walks every note (S-L3).
  const statsAfterSave = useRef(new Debouncer(STATS_REFRESH_DEBOUNCE_MS));
  useEffect(() => () => statsAfterSave.current.cancel(), []);

  const fetchNoteList = useCallback(async () => {
    const info = await listNotesInfo({ kinds: 'all' });
    const md: NoteSummary[] = [];
    const html: NoteSummary[] = [];
    for (const n of info.notes) {
      if (n.kind === 'html') html.push(n);
      else if (n.kind === undefined || n.kind === 'md') md.push(n);
      // pdf: the desktop server never lists it; skip it if it ever does.
    }
    setNotes(md);
    setHtmlFiles(html);
    setNotesTruncated(info.truncated);
    if (info.truncated && !notesTruncatedRef.current) {
      showToast(t().tooManyNotes);
    }
    notesTruncatedRef.current = info.truncated;
    return md;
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
        // The waits above can be long (stats walk every note at start-up): a note or HTML file
        // the user opened meanwhile, and any text typed into it, stays (audit M4).
        const nothingOpen = () => !activeNotePathRef.current && !htmlPathRef.current;
        await loadIfStillIdle({
          idle: nothingOpen,
          fetch: async () => (await fetchNoteToShow(list[0].path))?.data ?? null,
          show: showLoadedNote,
        });
      }
    },
    [fetchNoteList, fetchNoteToShow, showLoadedNote]
  );

  /** Asks the server again whether the notes folder can be used (updates the banner). */
  const refreshFolderStatus = useCallback(async () => {
    try {
      applyLoadedSettings(await getSettings());
    } catch {
      // keep the current banner
    }
  }, [applyLoadedSettings]);

  // Initial load: settings and notes load separately, so one failing doesn't block the other
  useEffect(() => {
    getSettings()
      .then(applyLoadedSettings)
      .catch((err) => showToast(t().loadSettingsFailed((err as Error).message)));

    (async () => {
      try {
        await refreshNotes(true);
      } catch (err) {
        // 503: the notes folder can't be used; the banner (from the settings) says why.
        if (getErrorStatus(err) === 503) {
          if (!showFolderProblemFrom(err)) await refreshFolderStatus();
        } else showToast(t().loadNoteListFailed((err as Error).message));
      }
      // Unsaved text from an earlier run (a crash, a closed window, the server gone).
      try {
        await checkDraftsRef.current();
      } finally {
        recoveryReadyRef.current = true;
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

  const handleSaveNoteRef = useRef<(overrideContent?: string, options?: SaveOptions) => Promise<SaveResult>>(
    async () => 'skipped'
  );

  /**
   * "Keep both": the editor text goes to a new note next to `path` (in the same notes
   * folder), anything typed meanwhile follows it, then `path` is reloaded.
   */
  const keepBoth = useCallback(
    async (path: string, session: number): Promise<SaveResult> => {
      const lang = getLang();
      const rootId = rootIdRef.current;
      try {
        // The text the copy holds now (the draft of that text is no longer needed).
        let copied = '';
        const { path: copyPath } = await keepBothKeepingText({
          current: () => contentRef.current,
          create: async (n, text) => {
            const made = await createNote(copyNoteName(path, lang, n), text, rootId);
            copied = text;
            return made;
          },
          update: async (copy, text, baseHash) => {
            const saved = await saveNote(copy, text, { baseHash, rootId });
            copied = text;
            return saved;
          },
          isTaken: (err) => getErrorStatus(err) === 409,
          reload: async () => {
            if (sessionRef.current !== session) return false;
            await dropDraft(path, copied); // the text is in the copy now
            return loadNoteByPath(path);
          },
        });
        void refreshNotes(false).catch(() => {});
        showToast(t().keptBothToast(copyPath));
        return 'saved';
      } catch (err) {
        void refreshNotes(false).catch(() => {});
        if (err instanceof KeepBothError) {
          showToast(
            err.kind === 'kept_changing' && err.copyPath
              ? t().keepBothKeptChanging(err.copyPath)
              : t().keepBothNoFreeName
          );
        } else {
          // Server and network errors already come in the user's language.
          showToast(t().keepBothFailed((err as Error).message || t().unknownError));
        }
        return 'failed';
      }
    },
    [dropDraft, loadNoteByPath, refreshNotes, showToast]
  );

  /**
   * The open note changed on disk while it has unsaved edits: asks what to keep. Whatever a
   * choice throws away is kept first ("Overwrite": the server keeps the disk version;
   * "Reload": the editor text goes to the note's history; "Keep both": a new note).
   */
  // Phone copy in mobile/EditScreen.tsx (handleConflict, save): change both together.
  const handleConflict = useCallback(
    async (failedPath: string, session: number): Promise<SaveResult> => {
      setBlocked(failedPath);
      const choice = await askConflict();
      if (sessionRef.current !== session) return 'skipped';
      if (choice === 'overwrite') {
        return handleSaveNoteRef.current(undefined, { force: true, manual: true });
      }
      if (choice === 'reload' || choice === 'keep') {
        // No typing until it is done: what is on screen is what gets kept.
        setEditLocked(true);
        try {
          if (choice === 'keep') return await keepBoth(failedPath, session);
          // The text kept in history (none taken: the editor held the saved text).
          let kept = lastSavedBodyRef.current;
          const result = await reloadKeepingText({
            current: () => contentRef.current,
            saved: () => lastSavedBodyRef.current,
            snapshot: async (text) => {
              await snapshotNote(failedPath, text, rootIdRef.current);
              kept = text;
            },
            // The text is in the note's history now: its draft is not needed.
            reload: async () => {
              await dropDraft(failedPath, kept);
              return loadNoteByPath(failedPath);
            },
          });
          if (result === 'failed') showToast(t().notSavedRetryToast);
          return result;
        } catch (err) {
          // The copy couldn't be kept: refuse rather than lose the text.
          showToast(t().snapshotBeforeReloadFailed((err as Error).message || t().unknownError));
          return 'failed';
        } finally {
          setEditLocked(false);
        }
      }
      showToast(t().notSavedRetryToast);
      return 'failed';
    },
    [askConflict, dropDraft, keepBoth, loadNoteByPath, setBlocked, setEditLocked, showToast]
  );

  /**
   * Saves the open note through the save queue (one save at a time, in order).
   * 'saved': the note on disk now matches what was sent. 'skipped': nothing to
   * save, or the open note changed before this save's turn. 'failed': tried and failed.
   */
  // Phone copy in mobile/EditScreen.tsx (save, adoptIfLanded): change both together.
  const handleSaveNote = useCallback(
    async (overrideContent?: string, options: SaveOptions = {}): Promise<SaveResult> => {
      if (!activeNotePathRef.current) return 'skipped';
      clearAutoSaveTimer();
      const session = sessionRef.current;

      let failure: unknown = null;
      let failedPath = '';
      let tooBig = false;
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
            const landed = adoptLandedSave(unanswered, targetPath, {
              ...onDisk,
              content: toEditorText(onDisk.content),
            });
            if (!landed) return false;
            baseMtimeRef.current = landed.baseMtime;
            if (landed.baseHash) baseHashRef.current = landed.baseHash;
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
          setSaveTooBig(false);
          return 'skipped';
        }
        // Over the server limit: don't send it at all (it would get 413 every time).
        if (tooBigToSave(body)) {
          tooBig = true;
          failedPath = targetPath;
          return 'failed';
        }

        setIsSaving(true);
        try {
          const put = () =>
            saveNote(targetPath, body, {
              baseMtime: baseMtimeRef.current,
              baseHash: baseHashRef.current,
              rootId: rootIdRef.current,
              force: options.force,
              reason: options.reason,
            });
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
            if (typeof saved?.hash === 'string') baseHashRef.current = saved.hash;
            lastSavedBodyRef.current = body;
            if (unansweredSaveRef.current?.path === targetPath) unansweredSaveRef.current = null;
            markSaved(body);
            setSaveErrorCount(0);
            setSaveTooBig(false);
            // The draft is done when this text is all there is; newer typing is journaled
            // again on the new base, so a later recovery is not taken for a conflict.
            const cur = currentDraft();
            if (cur) void journal.afterSave(cur, body);
          }
          statsAfterSave.current.schedule(() => void refreshStats());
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
      // Keep the text that didn't reach the disk (the server may be gone: IndexedDB too).
      // (Too big: written like the 2 s journal, not forced on every pause of a 5 MB text.)
      if (sessionRef.current === session) journalNow(!tooBig);
      const status = tooBig ? 413 : getErrorStatus(failure);
      if (!retriesAfterSaveFailure(status)) {
        // 413 (over 5 MB): trying again never helps, so no timed retries. The text stays on
        // screen and in the drafts; the next edit tries again (cheap: checked here first).
        if (options.manual || !saveTooBigRef.current) showToast(t().noteTooBigToSave);
        saveTooBigRef.current = true;
        setSaveTooBig(true);
        return 'failed';
      }
      const message = (failure as Error).message || t().unknownError;

      if (status === 409) {
        return handleConflict(failedPath, session);
      }
      if (status === 412 || status === 403) {
        // 412: the notes folder changed since this note was opened. 403: the file is
        // read-only. Never forced: keep the text on screen and say why.
        setBlocked(failedPath);
        if (status === 403) setReadOnly(true); // became read-only after it was opened
        setStickyNotice(message);
        return 'failed';
      }
      if (status === 503 && showFolderProblemFrom(failure)) {
        // The notes folder went missing: the banner says so; the text stays on screen.
        setSaveErrorCount((c) => c + 1);
        return 'failed';
      }
      if (status === 404) {
        // The note is gone: never drop the text; offer to save it as a new note.
        setBlocked(failedPath);
        if (sessionRef.current === session) {
          setNoteGone({ path: failedPath, name: activeNoteNameRef.current, rootId: rootIdRef.current });
        }
        else showToast(t().noteFileMissing);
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
    [clearAutoSaveTimer, currentDraft, handleConflict, journal, journalNow, markSaved, refreshStats, saveQueue, setBlocked, setReadOnly, showFolderProblemFrom, showToast]
  );
  handleSaveNoteRef.current = handleSaveNote;

  /**
   * Re-checks the open note when the window gets focus again: a note changed on disk with no
   * unsaved edits reloads quietly; with unsaved edits the conflict dialog opens now, not at
   * the next save.
   */
  const lastRecheckRef = useRef(0);
  const recheckOpenNote = useCallback(async () => {
    const path = activeNotePathRef.current;
    if (!path || conflictResolveRef.current) return;
    if (pathOpRef.current === path || deletedPathRef.current === path) return;
    if (unansweredSaveRef.current?.path === path) return; // the next save sorts that out
    const now = Date.now();
    if (now - lastRecheckRef.current < 1000) return; // focus + visibilitychange together
    lastRecheckRef.current = now;
    const session = sessionRef.current;
    // Set inside the queued job (an object, so TypeScript doesn't narrow it to 'none').
    const outcome: { action: 'none' | 'reload' | 'conflict' } = { action: 'none' };
    await saveQueue.enqueue(async (): Promise<SaveResult> => {
      const same = () => sessionRef.current === session && activeNotePathRef.current === path;
      if (!same() || conflictResolveRef.current) return 'skipped';
      let meta;
      try {
        meta = await getNoteMeta(path);
      } catch {
        return 'skipped'; // gone or unreadable: the next save reports it
      }
      if (!same()) return 'skipped';
      if (rootIdRef.current && meta.root_id !== rootIdRef.current) return 'skipped';
      if (meta.read_only !== readOnlyRef.current) setReadOnly(meta.read_only);
      outcome.action = diskCheckAction({ baseHash: baseHashRef.current, diskHash: meta.hash, dirty: hasUnsavedEdits() });
      if (outcome.action !== 'reload') return 'skipped';
      let data: NoteContent;
      try {
        data = await getNote(path);
      } catch {
        outcome.action = 'none';
        return 'skipped';
      }
      if (!same()) {
        outcome.action = 'none';
        return 'skipped';
      }
      if (hasUnsavedEdits()) {
        outcome.action = 'conflict'; // typed while the new version was loading
        return 'skipped';
      }
      applyDiskVersion(data);
      return 'saved';
    });
    if (sessionRef.current !== session) return;
    if (outcome.action === 'reload') showToast(t().noteReloadedFromDisk);
    if (outcome.action === 'conflict') await handleConflict(path, session);
  }, [applyDiskVersion, handleConflict, hasUnsavedEdits, saveQueue, setReadOnly, showToast]);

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

  // Unsaved text journal: every 2 s while the note has unsaved edits (a timer started by the
  // first edit, not reset by later ones, so steady typing is still kept every 2 s and a big
  // note is not copied on every key).
  // While the note stays unsaved the timer keeps running: unchanged text is written again
  // every DRAFT_REFRESH_MS (another window may have replaced this note's draft meanwhile).
  useEffect(() => {
    if (!isDirty || !activeNotePath || draftTimerRef.current !== null) return;
    const tick = () => {
      draftTimerRef.current = setTimeout(() => {
        draftTimerRef.current = null;
        // Conflict "Reload"/"Keep both" keep the text themselves while the editor is locked.
        if (!editLockedRef.current) journalNow();
        if (hasUnsavedEdits()) tick();
      }, DRAFT_INTERVAL_MS);
    };
    tick();
  }, [activeNotePath, content, hasUnsavedEdits, isDirty, journalNow]);

  // The page is being hidden or closed (also when the computer turns off or the app is
  // force-quit, at best): keep the text at once, IndexedDB plus a keepalive request.
  useEffect(() => {
    const flush = () => {
      if (!hasUnsavedEdits() || editLockedRef.current) return;
      const d = currentDraft();
      if (d) journal.flushNow(d);
    };
    const onHidden = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHidden);
      if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    };
  }, [currentDraft, hasUnsavedEdits, journal]);

  // Check in with the server so it knows the window is open; it stops by itself a few
  // minutes after the window is closed (there is no console window to close on Windows).
  // The heartbeat stays as a fallback beside the presence connection.
  const presenceRef = useRef<Presence | null>(null);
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
    // The presence connection (S-M7): open while this window is open, also while the page's
    // timers are paused (frozen tab, sleep), so the server doesn't stop under an open window.
    const presence = new Presence({ open: openPresence, onGone: setServerGone, lock: browserPresenceLock() });
    presenceRef.current = presence;
    presence.start();
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        ping();
        presence.wake();
      }
    };
    const onBack = () => presence.wake();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onBack);
    window.addEventListener('pageshow', onBack);
    return () => {
      clearInterval(timer);
      presence.stop();
      presenceRef.current = null;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onBack);
      window.removeEventListener('pageshow', onBack);
    };
  }, []);

  /** "Check again" on the notes folder banner (also runs when the window gets focus). */
  const handleRetryNotesFolder = useCallback(async () => {
    await refreshFolderStatus();
    try {
      await refreshNotes(!activeNotePathRef.current && !htmlPathRef.current);
    } catch (err) {
      if (!showFolderProblemFrom(err)) showToast(t().loadNoteListFailed((err as Error).message));
    }
  }, [refreshFolderStatus, refreshNotes, showFolderProblemFrom, showToast]);

  /** "Create an empty folder here" on the missing-folder banner (asks first). */
  const handleRecreateNotesFolder = useCallback(async () => {
    const folder = notesFolderRef.current;
    if (!folder || folder.status !== 'missing') return;
    if (!window.confirm(t().notesFolderRecreateConfirm(folder.path))) return;
    try {
      setNotesFolder(notesFolderProblem(await recreateNotesFolder()));
    } catch (err) {
      showToast(t().notesFolderRecreateFailed((err as Error).message || t().unknownError));
      return;
    }
    await handleRetryNotesFolder();
  }, [handleRetryNotesFolder, showToast]);

  // Back in the window: the open note may have changed on disk (sync tools, another
  // editor), and a missing notes folder may be back (drive plugged in).
  useEffect(() => {
    const onBack = () => {
      if (document.visibilityState !== 'visible') return;
      void recheckOpenNote();
      if (notesFolderRef.current && notesFolderRef.current.status !== 'fallback') {
        void handleRetryNotesFolder();
      }
    };
    window.addEventListener('focus', onBack);
    document.addEventListener('visibilitychange', onBack);
    return () => {
      window.removeEventListener('focus', onBack);
      document.removeEventListener('visibilitychange', onBack);
    };
  }, [recheckOpenNote, handleRetryNotesFolder]);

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

  /**
   * Shows an HTML file read-only. The open note is saved and closed first, so no note code path
   * (saving, drafts, links, stats, chat drop) runs while an HTML file is on screen.
   */
  const openHtml = useCallback(
    async (path: string): Promise<boolean> => {
      if (htmlPathRef.current === path && !activeNotePathRef.current) {
        setMobileTab('note');
        return true;
      }
      const session = sessionRef.current;
      // The same protection as switching notes (switchNote): keep saving while typing goes on,
      // stay when text would be lost, and give up when another note or file was opened
      // meanwhile (its load aborts ours through loadAbortRef). There is nothing to fetch.
      const ok = await switchNote({
        save: saveBeforeLeave,
        fetch: async () => {
          loadAbortRef.current?.abort();
          const controller = new AbortController();
          loadAbortRef.current = controller;
          return { data: path, signal: controller.signal };
        },
        isSameNote: () => sessionRef.current === session,
        hasUnsavedEdits,
        currentText: () => contentRef.current,
        show: (p: string) => {
          if (activeNotePathRef.current) clearActiveNote();
          htmlPathRef.current = p;
          setHtmlPath(p);
        },
      });
      if (ok) setMobileTab('note');
      return ok;
    },
    [clearActiveNote, hasUnsavedEdits, saveBeforeLeave]
  );

  const handleSelectNote = useCallback(
    async (nextPath: string): Promise<boolean> => {
      if (isHtmlPath(nextPath)) return openHtml(nextPath);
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
    [fetchNoteToShow, hasUnsavedEdits, openHtml, saveBeforeLeave, showLoadedNote]
  );

  /** Reads a note for the draft check: null when it is gone (404); other errors throw. */
  const readNoteForDraft = useCallback(async (path: string) => {
    try {
      const n = await getNote(path);
      return { text: toEditorText(n.content), hash: n.hash ?? '' };
    } catch (err) {
      if (getErrorStatus(err) === 404) return null;
      throw err;
    }
  }, []);

  /**
   * Looks for kept unsaved text that differs from the note on disk (all notes of the notes
   * folder in use, or `onlyPath`) and queues it for the recovery dialog.
   */
  const checkDrafts = useCallback(
    async (onlyPath?: string) => {
      await journal.idle();
      const remove = (r: string, p: string, texts: string[]) => journal.remove(r, p, texts);
      const skip = (key: string) => postponedRef.current.has(key);
      let found: Recoverable[];
      try {
        if (onlyPath) {
          const rootId = rootIdRef.current;
          if (!rootId) return;
          found = await findRecoverable({
            rootId,
            stores: [idbDraftStore, serverDraftStore],
            readNote: readNoteForDraft,
            remove,
            onlyPath,
            skip,
          });
        } else {
          // One listing: it gives the notes folder in use now and the server's drafts.
          found = await scanDrafts({
            listServer: listDrafts,
            fallbackRootId: rootIdRef.current,
            idb: idbDraftStore,
            server: serverDraftStore,
            readNote: readNoteForDraft,
            remove,
            skip,
          });
        }
      } catch {
        return;
      }
      if (found.length === 0) return;
      setRecovery((prev) => {
        const known = new Set(prev.map((r) => draftKey(r.draft.rootId, r.draft.path)));
        return [...prev, ...found.filter((r) => !known.has(draftKey(r.draft.rootId, r.draft.path)))];
      });
    },
    [journal, readNoteForDraft]
  );
  checkDraftsRef.current = checkDrafts;

  // Opening a note (after the start-up check): is there kept text for it?
  useEffect(() => {
    const path = activeNotePathRef.current;
    if (!recoveryReadyRef.current || !path) return;
    void checkDrafts(path);
  }, [noteSessionKey, checkDrafts]);

  const finishRecoveryItem = useCallback((item: Recoverable) => {
    setRecovery((prev) => prev.filter((r) => r !== item));
  }, []);

  /** Shows `path` (a restored or new note): reloads it if it is open and untouched. */
  const showRecoveredNote = useCallback(
    async (path: string) => {
      await refreshNotes(false).catch(() => {});
      if (activeNotePathRef.current === path) {
        // Checked again right before showing: text typed while the note loads stays (audit L6).
        // (That text is on the old base, so its next save asks about the conflict.)
        const session = sessionRef.current;
        await loadIfStillIdle({
          idle: () =>
            sessionRef.current === session && activeNotePathRef.current === path && !hasUnsavedEdits(),
          fetch: async () => (await fetchNoteToShow(path))?.data ?? null,
          show: showLoadedNote,
        });
      } else {
        await handleSelectNote(path);
      }
    },
    [fetchNoteToShow, handleSelectNote, hasUnsavedEdits, refreshNotes, showLoadedNote]
  );

  const handleRecoveryRestore = useCallback(async () => {
    const item = recovery[0];
    if (!item) return;
    setRecoveryBusy(true);
    try {
      const { draft } = item;
      const result = await restoreIntoNote({
        draft,
        readNote: readNoteForDraft,
        // In the save queue, so it never runs between another save's steps. The reason
        // makes the server keep the replaced text as an earlier version first.
        save: async (text, baseHash) => {
          await saveQueue.enqueue(() => saveNote(draft.path, text, { baseHash, rootId: draft.rootId, reason: 'recover' }));
        },
        isConflict: (err) => getErrorStatus(err) === 409,
        isMissing: (err) => getErrorStatus(err) === 404,
      });
      if (result === 'restored') {
        await journal.remove(draft.rootId, draft.path, item.texts);
        finishRecoveryItem(item);
        await showRecoveredNote(draft.path);
        showToast(t().draftRestored(noteNameOf(draft.path)));
        return;
      }
      // Changed or gone since: say so; only "Save as a new note" and "Discard" stay.
      const disk = result === 'missing' ? null : await readNoteForDraft(draft.path).catch(() => item.disk);
      setRecovery((prev) => prev.map((r) => (r === item ? { ...item, disk, changed: true } : r)));
    } catch (err) {
      showToast(t().draftActionFailed((err as Error).message || t().unknownError));
    } finally {
      setRecoveryBusy(false);
    }
  }, [finishRecoveryItem, journal, readNoteForDraft, recovery, saveQueue, showRecoveredNote, showToast]);

  const handleRecoverySaveAsNew = useCallback(async () => {
    const item = recovery[0];
    if (!item) return;
    setRecoveryBusy(true);
    try {
      const { draft } = item;
      const created = await saveAsNewNote({
        path: draft.path,
        text: draft.text,
        lang: getLang(),
        create: (name, text) => createNote(name, text, draft.rootId),
        isTaken: (err) => getErrorStatus(err) === 409,
      });
      await journal.remove(draft.rootId, draft.path, item.texts);
      finishRecoveryItem(item);
      await showRecoveredNote(created.path);
      showToast(t().draftSavedAsNew(created.path));
    } catch (err) {
      showToast(t().draftActionFailed((err as Error).message || t().unknownError));
    } finally {
      setRecoveryBusy(false);
    }
  }, [finishRecoveryItem, journal, recovery, showRecoveredNote, showToast]);

  const handleRecoveryDiscard = useCallback(async () => {
    const item = recovery[0];
    if (!item || !window.confirm(t().draftDiscardConfirm)) return;
    setRecoveryBusy(true);
    try {
      await journal.remove(item.draft.rootId, item.draft.path, item.texts);
      finishRecoveryItem(item);
    } finally {
      setRecoveryBusy(false);
    }
  }, [finishRecoveryItem, journal, recovery]);

  /** "Later": both copies stay; asked again at the next start or when that note is opened. */
  const handleRecoveryLater = useCallback(() => {
    const item = recovery[0];
    if (!item) return;
    postponedRef.current.add(draftKey(item.draft.rootId, item.draft.path));
    finishRecoveryItem(item);
  }, [finishRecoveryItem, recovery]);

  /** A save got 404: the text on screen goes to a new note next to where the note was. */
  const handleNoteGoneSaveAsNew = useCallback(async () => {
    const gone = noteGone;
    if (!gone) return;
    setRecoveryBusy(true);
    setEditLocked(true);
    try {
      const rootId = gone.rootId;
      const stillOpen = activeNotePathRef.current === gone.path;
      let text = contentRef.current;
      if (!stillOpen) {
        // Another note is open now: use the kept draft of the vanished note, never the
        // other note's text.
        await journal.idle();
        const kept = rootId
          ? (await idbDraftStore.get(rootId, gone.path).catch(() => null)) ??
            (await serverDraftStore.get(rootId, gone.path).catch(() => null))
          : null;
        if (!kept) {
          setNoteGone(null);
          showToast(t().draftActionFailed(t().unknownError));
          return;
        }
        text = kept.text;
      }
      const created = await saveAsNewNote({
        path: gone.path,
        text,
        lang: getLang(),
        create: (name, body) => createNote(name, body, rootId),
        isTaken: (err) => getErrorStatus(err) === 409,
      });
      if (rootId) await journal.remove(rootId, gone.path, [text]);
      setNoteGone(null);
      if (stillOpen && activeNotePathRef.current === gone.path) showLoadedNote(created);
      await refreshNotes(false).catch(() => {});
      showToast(t().draftSavedAsNew(created.path));
    } catch (err) {
      showToast(t().draftActionFailed((err as Error).message || t().unknownError));
    } finally {
      setEditLocked(false);
      setRecoveryBusy(false);
    }
  }, [journal, noteGone, refreshNotes, setEditLocked, showLoadedNote, showToast]);

  const handleCreateNote = useCallback(
    async (name: string) => {
      try {
        const session = sessionRef.current;
        let created: NoteContent | null = null;
        // The same protection as switching notes: typing into the old note while the new one
        // is being created is saved before the new note is shown (audit L5).
        const shown = await switchNote({
          save: saveBeforeLeave,
          fetch: async () => {
            loadAbortRef.current?.abort();
            const controller = new AbortController();
            loadAbortRef.current = controller;
            created = await createNote(name);
            return { data: created, signal: controller.signal };
          },
          isSameNote: () => sessionRef.current === session,
          hasUnsavedEdits,
          currentText: () => contentRef.current,
          show: showLoadedNote,
        });
        if (!created) return; // stayed on the old note before anything was created
        await refreshNotes(false);
        if (shown) setMobileTab('note');
        showToast(t().noteCreated((created as NoteContent).name));
      } catch (err) {
        showToast(t().createFailed((err as Error).message));
      }
    },
    [hasUnsavedEdits, refreshNotes, saveBeforeLeave, showLoadedNote, showToast]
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

  /** Deletes an HTML file: no note state, drafts or chat history to look after. */
  const deleteHtml = useCallback(
    async (path: string) => {
      try {
        const res = await deleteNote(path);
        if (htmlPathRef.current === path) {
          htmlPathRef.current = null;
          setHtmlPath(null);
        }
        await fetchNoteList().catch(() => undefined);
        showToast(res?.moved_to_trash ? t().fileDeletedToTrash : t().noteDeleted);
      } catch (err) {
        showToast(t().deleteFailed((err as Error).message));
      }
    },
    [fetchNoteList, showToast]
  );

  const handleDeleteNote = useCallback(
    async (notePath: string) => {
      if (isHtmlPath(notePath)) {
        await deleteHtml(notePath);
        return;
      }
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
    [clearActiveNote, clearAutoSaveTimer, deleteHtml, fetchNoteList, handleSaveNote, hasUnsavedEdits, loadNoteByPath, saveQueue, showToast, withPathOp]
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
        // An open HTML file inside the deleted folder: close its viewer.
        const openHtml = htmlPathRef.current;
        if (openHtml && openHtml.startsWith(`${folderPath}/`)) {
          htmlPathRef.current = null;
          setHtmlPath(null);
        }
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
        // A kept draft of the note follows it.
        if (rootIdRef.current) void journal.rename(rootIdRef.current, oldPath, renamed.path);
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
    [clearAutoSaveTimer, handleSaveNote, hasUnsavedEdits, journal, saveQueue, setBlocked, showToast, withPathOp]
  );

  /**
   * Renames or moves an HTML file. The server answers {path, name, kind, …} (no note text) and
   * there is no editor, draft or chat history to carry along: only the open viewer follows.
   */
  const renameHtml = useCallback(
    async (oldPath: string, target: string, moved: boolean) => {
      try {
        const res = (await renameNote(oldPath, target)) as unknown as { path: string };
        if (htmlPathRef.current === oldPath) {
          htmlPathRef.current = res.path;
          setHtmlPath(res.path);
        }
        await refreshNotes(false).catch(() => undefined);
        const name = res.path.split('/').pop() || res.path;
        showToast(moved ? t().fileMoved(name) : t().fileRenamed(name));
      } catch (err) {
        showToast((moved ? t().moveFailed : t().renameFailed)((err as Error).message));
      }
    },
    [refreshNotes, showToast]
  );

  const handleRenameNote = useCallback(
    async (oldPath: string, newName: string) => {
      if (isHtmlPath(oldPath)) {
        await renameHtml(oldPath, newName, false);
        return;
      }
      try {
        const renamed = await renameOrMove(oldPath, newName);
        await refreshNotes(false).catch(() => undefined);
        showToast(t().noteRenamed(renamed.name));
      } catch (err) {
        showToast(t().renameFailed((err as Error).message));
      }
    },
    [refreshNotes, renameHtml, renameOrMove, showToast]
  );

  const handleMoveNote = useCallback(
    async (notePath: string, targetFolder: string) => {
      const fileName = notePath.includes('/')
        ? notePath.slice(notePath.lastIndexOf('/') + 1)
        : notePath;
      const newPath = targetFolder ? `${targetFolder}/${fileName}` : fileName;
      if (newPath === notePath) return;
      if (isHtmlPath(notePath)) {
        await renameHtml(notePath, newPath, true);
        return;
      }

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
    [refreshNotes, renameHtml, renameOrMove, showToast]
  );

  const notePaths = useMemo(() => notes.map((n) => n.path), [notes]);
  const sidebarNotes = useMemo(() => (htmlFiles.length ? [...notes, ...htmlFiles] : notes), [notes, htmlFiles]);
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

  // An ordinary Markdown link to another note (`[x](other.md)`): open it here, like a wiki link.
  const handleOpenNoteLink = useCallback(
    (href: string) => {
      const path = resolveNoteLink(href, activeNotePathRef.current, notePathsRef.current);
      if (path) {
        void handleSelectNote(path);
        return;
      }
      showToast(t().noteLinkNotFound(href));
    },
    [handleSelectNote, showToast]
  );

  const handleJumpToSearchMatch = useCallback(
    async (match: SearchMatch) => {
      const ok = await handleSelectNote(match.path);
      if (!ok || isHtmlPath(match.path)) return;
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
      const result = await handleSaveNote(next, { reason: 'ai' });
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
        const savedAt = await handleSaveNote(dropped.markdown, { reason: 'ai' });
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
      const saved = await handleSaveNote(result.updatedMarkdown, { reason: 'ai' });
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

  // The app was restarted (no working token any more) while the open note has unsaved text:
  // keep the text (IndexedDB, the server copy fails without a token) and show a banner instead
  // of leaving for the "reopen the app" page. Once only: later edits are still journaled.
  const [relaunchKept, setRelaunchKept] = useState(false);
  const relaunchKeptRef = useRef(false);
  useEffect(() => {
    setRelaunchGuard(() => {
      if (relaunchKeptRef.current) return true;
      if (!hasUnsavedEdits()) return false;
      relaunchKeptRef.current = true;
      const d = currentDraft();
      if (d) void journal.write(d, { force: true });
      // No working token any more: leave the presence lock to a window that has one.
      presenceRef.current?.stop();
      setRelaunchKept(true);
      return true;
    });
    return () => setRelaunchGuard(null);
  }, [currentDraft, hasUnsavedEdits, journal]);

  // Saves, renames and deletes that couldn't keep an earlier version say so once per session.
  useEffect(() => {
    setHistoryWarningHandler(() => showToast(t().historyKeepFailedToast));
    return () => setHistoryWarningHandler(null);
  }, [showToast]);

  // "Previous versions" of the open note, and the Trash view.
  const [historyOpen, setHistoryOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);

  const handleOpenHistory = useCallback(async () => {
    // Save typing first, so a conflict dialog (if any) comes before the panel, and the
    // panel compares against what is on disk.
    if (hasUnsavedEdits()) await handleSaveNote(undefined, { manual: true });
    if (activeNotePathRef.current) setHistoryOpen(true);
  }, [handleSaveNote, hasUnsavedEdits]);

  /** Restores an earlier version of the open note. True when it did. */
  const handleRestoreVersion = useCallback(
    async (id: string, label: string): Promise<boolean> => {
      const path = activeNotePathRef.current;
      if (!path) return false;
      const session = sessionRef.current;
      // Set inside the queued job (an object, so TypeScript doesn't narrow it away).
      const out: { note: NoteContent | null; error: unknown } = { note: null, error: null };
      const result = await restoreVersionFlow({
        confirm: () => window.confirm(t().historyRestoreConfirm(label)),
        hasUnsavedEdits,
        saveFirst: () => handleSaveNote(undefined, { manual: true }),
        restore: async () => {
          await saveQueue.enqueue(async (): Promise<SaveResult> => {
            if (sessionRef.current !== session || activeNotePathRef.current !== path) return 'skipped';
            try {
              // base_hash: never replaces a change this window hasn't seen.
              out.note = await restoreHistoryVersion(path, id, {
                baseHash: baseHashRef.current,
                rootId: rootIdRef.current,
              });
              return 'saved';
            } catch (err) {
              out.error = err;
              return 'failed';
            }
          });
          return out.note && sessionRef.current === session ? 'restored' : 'failed';
        },
      });
      if (result === 'save_failed') {
        showToast(t().historySaveFirstFailed);
      } else if (result === 'restored' && out.note) {
        applyDiskVersion(out.note);
        showToast(t().historyRestored(label));
        void refreshStats();
        return true;
      } else if (out.error) {
        showToast(t().historyRestoreFailed((out.error as Error).message || t().unknownError));
      }
      return false;
    },
    [applyDiskVersion, handleSaveNote, hasUnsavedEdits, refreshStats, saveQueue, showToast]
  );

  const handleTrashRestored = useCallback(
    (path: string, kind: 'note' | 'folder', fileKind?: 'md' | 'html' | 'pdf' | 'folder') => {
      void refreshNotes(false).catch(() => {});
      // Route by the server's file_kind: html opens in the viewer, pdf (never on desktop) stays shut.
      if (fileKind === 'html') {
        setTrashOpen(false);
        void openHtml(path);
        return;
      }
      if (fileKind === 'pdf') return;
      if (kind === 'note') {
        setTrashOpen(false);
        void handleSelectNote(path);
      }
    },
    [handleSelectNote, openHtml, refreshNotes]
  );

  const handleRefreshNotes = useCallback(() => {
    refreshNotes(false).catch((err) => {
      if (!showFolderProblemFrom(err)) showToast(t().loadNoteListFailed((err as Error).message));
    });
  }, [refreshNotes, showFolderProblemFrom, showToast]);

  const syncConnectedRef = useRef(false);
  const syncDebounceTimerRef = useRef<number | null>(null);
  const handleSynced = useCallback(() => {
    void refreshNotes(false).catch(() => {});
    void recheckOpenNote();
  }, [recheckOpenNote, refreshNotes]);

  // One notice when automatic sync keeps failing (3 in a row) or the Google sign-in was refused.
  const syncWatchRef = useRef(new SyncFailureWatch());
  const runBackgroundSync = useCallback(
    async (reason?: 'poll') => {
      if (!syncConnectedRef.current || !navigator.onLine) return;
      let notice: SyncNotice;
      try {
        const { summary } = await triggerSyncNow(reason);
        if (summary.downloaded > 0 || summary.conflicts > 0 || summary.trashed_local > 0) {
          handleSynced();
        }
        notice = syncWatchRef.current.record(outcomeOfSummary(summary));
      } catch (err) {
        // A single failure is usually a passing network hiccup: retried on the next trigger.
        notice = syncWatchRef.current.record(outcomeOfError(getErrorStatus(err), getErrorBody(err)));
      }
      if (notice === 'failing') showToast(t().syncAutoFailing);
      else if (notice === 'reconnect') showToast(t().syncAutoReconnect);
    },
    [handleSynced, showToast]
  );

  // Google Drive auto-sync: once at startup + incremental 3-minute poll while visible.
  useEffect(() => {
    let alive = true;
    let pollId: number | null = null;
    void getSyncStatus()
      .then((s) => {
        if (!alive) return;
        syncConnectedRef.current = s.connected;
        if (s.connected) {
          void runBackgroundSync();
        }
        pollId = window.setInterval(() => {
          if (document.hidden || !syncConnectedRef.current) return;
          void runBackgroundSync('poll');
        }, 3 * 60 * 1000);
      })
      .catch(() => {});
    return () => {
      alive = false;
      if (pollId !== null) window.clearInterval(pollId);
    };
  }, [runBackgroundSync]);

  // Debounced auto-sync 5 s after a note save when connected to Google Drive.
  useEffect(() => {
    if (savedTick === 0 || !syncConnectedRef.current) return;
    if (syncDebounceTimerRef.current !== null) window.clearTimeout(syncDebounceTimerRef.current);
    syncDebounceTimerRef.current = window.setTimeout(() => {
      syncDebounceTimerRef.current = null;
      void runBackgroundSync();
    }, 5000);
    return () => {
      if (syncDebounceTimerRef.current !== null) {
        window.clearTimeout(syncDebounceTimerRef.current);
        syncDebounceTimerRef.current = null;
      }
    };
  }, [savedTick, runBackgroundSync]);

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
  // Read once when the follow-up dialog opens (it only picks the dialog's starting insert mode).
  const followUpHasRealDropSpot = useMemo(
    () => (followUpSelection ? hasDropSpot(contentRef.current) : false),
    [followUpSelection]
  );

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
              className="h-7 w-7 rounded-md object-cover shadow-xs ring-1 ring-slate-700/60"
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
      {/* The notes folder can't be used: say so (never an empty library that looks normal) */}
      {pluginSafeMode && (
        <div
          role="alert"
          data-testid="plugin-safe-mode-banner"
          className="flex shrink-0 items-center gap-2 border-b border-amber-500/50 bg-amber-950/80 px-4 py-2 text-xs text-amber-100"
        >
          <span className="min-w-0 flex-1">
            {pluginSafeMode === 'url' ? t().pluginSafeModeUrlBanner : t().pluginSafeModeBanner}
          </span>
          <button
            type="button"
            data-testid="plugin-safe-mode-reenable"
            onClick={() => void handleReenablePlugins()}
            className="shrink-0 rounded-md border border-amber-400/60 px-2 py-1 font-medium text-amber-50 hover:bg-amber-900"
          >
            {t().pluginSafeModeReenable}
          </button>
        </div>
      )}
      {relaunchKept && (
        <div
          role="alert"
          data-testid="relaunch-banner"
          className="flex shrink-0 items-center gap-2 border-b border-amber-500/50 bg-amber-950/80 px-4 py-2 text-xs text-amber-100"
        >
          <span className="min-w-0 flex-1">{t().relaunchKeptBanner}</span>
        </div>
      )}
      {notesFolder && (
        <div
          role="alert"
          data-testid="notes-folder-banner"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-amber-500/50 bg-amber-950/80 px-4 py-2 text-xs text-amber-100"
        >
          <span className="min-w-0 flex-1 break-all">
            {notesFolder.status === 'missing'
              ? tr.notesFolderMissing(notesFolder.path)
              : notesFolder.status === 'unreadable'
                ? tr.notesFolderUnreadable(notesFolder.path)
                : tr.notesFolderFallback(notesFolder.configured ?? '', notesFolder.path)}
          </span>
          {notesFolder.status === 'missing' && (
            <button
              type="button"
              onClick={() => void handleRecreateNotesFolder()}
              className="shrink-0 rounded-md border border-amber-400/60 px-2 py-0.5 text-[11px] hover:bg-amber-900"
            >
              {tr.notesFolderRecreate}
            </button>
          )}
          {notesFolder.status !== 'fallback' && (
            <button
              type="button"
              onClick={() => void handleRetryNotesFolder()}
              className="shrink-0 rounded-md border border-amber-400/60 px-2 py-0.5 text-[11px] hover:bg-amber-900"
            >
              {tr.notesFolderRetry}
            </button>
          )}
          <button
            type="button"
            onClick={handleOpenSettings}
            className="shrink-0 rounded-md bg-amber-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-amber-500"
          >
            {tr.notesFolderChoose}
          </button>
        </div>
      )}

      <main className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Sidebar (Notes + Real-time TOC) */}
        <div
          className={`${
            mobileTab === 'sidebar' ? 'flex w-full' : 'hidden'
          } ${showLeftPane ? 'md:flex md:w-64 lg:w-72' : 'md:hidden'} shrink-0`}
        >
          <ErrorBoundary name="sidebar" fallback={panelFallback}>
          <TestCrash panel="sidebar" />
          <Sidebar
            notes={sidebarNotes}
            folders={folders}
            activeNotePath={activeNotePath ?? htmlPath}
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
            onOpenTrash={() => setTrashOpen(true)}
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
            name="workspace"
            fallback={(reset, error) => panelFallback(reset, error, tr.panelTextKept)}
            resetKey={activeNotePath ?? `html:${htmlPath ?? ''}`}
            onError={retryWorkspaceLoad}
          >
            <TestCrash panel="workspace" />
            {htmlPath && !activeNotePath ? (
              <section className="flex min-w-0 flex-1 flex-col" data-testid="html-workspace">
                <header className="flex shrink-0 items-center gap-2 border-b border-slate-800 bg-slate-900/60 px-4 py-2 text-sm">
                  <span className="truncate font-medium text-slate-200">{htmlPath.split('/').pop()}</span>
                  <span className="shrink-0 text-[11px] text-slate-500">{tr.htmlReadOnly}</span>
                </header>
                <div className="relative min-h-0 flex-1">
                  <Suspense fallback={<div className="p-4 text-sm text-slate-500">{tr.htmlLoading}</div>}>
                    <HtmlViewer key={htmlPath} path={htmlPath} />
                  </Suspense>
                </div>
              </section>
            ) : (
            <NoteWorkspace
              notePath={activeNotePath}
              editorKey={noteSessionKey}
              saveProblem={
                saveBlocked
                  ? tr.saveProblemBlocked
                  : saveTooBig
                    ? tr.saveProblemTooBig
                    : saveErrorCount > 0
                      ? tr.saveProblemRetrying
                      : null
              }
              readOnly={noteReadOnly}
              editLocked={editLocked}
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
              onOpenNoteLink={handleOpenNoteLink}
              notePaths={notePaths}
              backlinks={backlinks}
              backlinksTruncated={noteLinks.truncated}
              onOpenBacklink={handleOpenBacklink}
              onOpenGraph={handleOpenGraph}
              pluginSlot={pluginSlots.topBar}
              onReloadLinks={noteLinks.reload}
              onOpenHistory={handleOpenHistory}
            />
            )}
          </ErrorBoundary>
        </div>

        {/* Right AI Chat Panel */}
        <div
          className={`${
            mobileTab === 'chat' ? 'flex w-full' : 'hidden'
          } ${showRightPane ? 'md:flex md:w-[360px] lg:w-[420px]' : 'md:hidden'} shrink-0`}
        >
          <ErrorBoundary name="chat" fallback={panelFallback}>
          <TestCrash panel="chat" />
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
          name="follow-up"
          fallback={() => null}
          onError={handleFollowUpCrash}
        >
        <Suspense fallback={null}>
          <FollowUpModal
            selectedText={stripDropSpots(followUpSelection.text)}
            surroundingContext={stripDropSpots(findSurroundingContext(content, followUpSelection))}
            // Always offered: with no marker the answer goes at the end, where the virtual pin waits.
            // It is the starting choice only when the note has a real marker line.
            offerDropSpot={true}
            hasRealDropSpot={followUpHasRealDropSpot}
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

      {/* Previous versions of the open note */}
      {historyOpen && activeNotePath && (
        <ErrorBoundary name="history" fallback={() => null} resetKey={activeNotePath}>
          <HistoryModal
            notePath={activeNotePath}
            noteName={activeNoteName}
            currentText={content}
            readOnly={noteReadOnly}
            onRestore={handleRestoreVersion}
            onClose={() => setHistoryOpen(false)}
          />
        </ErrorBoundary>
      )}

      {/* Trash */}
      {trashOpen && (
        <ErrorBoundary name="trash" fallback={() => null}>
          <TrashModal
            onRestored={handleTrashRestored}
            onNotify={showToast}
            onClose={() => setTrashOpen(false)}
          />
        </ErrorBoundary>
      )}

      {/* Note links graph (Lazy-loaded; links feature) */}
      {graphOpen && linksOn && (
        <ErrorBoundary
          name="graph"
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
          name="settings"
          fallback={() => null}
          onError={() => { SettingsModal.retryAfterFailure(); setShowSettings(false); showToast(t().settingsOpenFailed); }}
        >
        <Suspense fallback={null}>
          <SettingsModal
            settings={settings ?? FALLBACK_SETTINGS}
            readOnly={!settings}
            onClose={() => {
              setShowSettings(false);
              void getSyncStatus().then((s) => { syncConnectedRef.current = s.connected; }).catch(() => {});
            }}
            onSynced={handleSynced}
            onBeforeNotesDirChange={ensureSavedBeforeLeave}
            onSaved={async (updated) => {
              const dirChanged = (settings?.notes_dir ?? '') !== updated.notes_dir;
              setSettings(updated);
              setNotesFolder(notesFolderProblem(updated.notes_folder));
              try {
                if (dirChanged) {
                  clearAutoSaveTimer();
                  // The note can't be saved any more (it belongs to the old notes folder):
                  // text not on disk (save failed and "continue" chosen, or typed meanwhile) is
                  // kept as a draft of the old folder and the user is told where it is (audit L7).
                  const kept = await keepTextBeforeClosing({
                    hasUnsavedEdits,
                    keep: async () => {
                      const d = currentDraft();
                      if (d) await journal.write(d, { force: true });
                    },
                  });
                  if (kept === 'kept') setStickyNotice(t().unsavedKeptForOldFolder);
                  clearAutoSaveTimer();
                  clearActiveNote();
                  // An open HTML file belongs to the old notes folder.
                  htmlPathRef.current = null;
                  setHtmlPath(null);
                  await refreshNotes(true);
                  // Kept text of the notes folder now in use.
                  void checkDraftsRef.current();
                } else {
                  await refreshNotes(!activeNotePathRef.current && !htmlPathRef.current);
                }
              } catch (err) {
                if (!showFolderProblemFrom(err)) showToast(t().loadNoteListFailed((err as Error).message));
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
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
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
                onClick={() => resolveConflict('keep')}
                className="rounded-lg border border-emerald-600 bg-emerald-900/40 px-3 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-900"
              >
                {tr.conflictKeepBoth}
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

      {recovery.length > 0 && (
        <DraftRecoveryModal
          mode="recover"
          noteName={noteNameOf(recovery[0].draft.path)}
          savedAt={recovery[0].draft.savedAt}
          draftText={recovery[0].draft.text}
          diskText={recovery[0].disk?.text ?? null}
          changed={recovery[0].changed}
          more={recovery.length - 1}
          busy={recoveryBusy}
          onRestore={() => void handleRecoveryRestore()}
          onSaveAsNew={() => void handleRecoverySaveAsNew()}
          onDiscard={() => void handleRecoveryDiscard()}
          onLater={handleRecoveryLater}
        />
      )}

      {noteGone && recovery.length === 0 && (
        <DraftRecoveryModal
          mode="gone"
          noteName={noteGone.name}
          draftText=""
          diskText={null}
          changed={false}
          more={0}
          busy={recoveryBusy}
          onRestore={() => {}}
          onSaveAsNew={() => void handleNoteGoneSaveAsNew()}
          onDiscard={() => {}}
          onLater={() => setNoteGone(null)}
        />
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
