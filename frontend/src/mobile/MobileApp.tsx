import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../i18n/index.ts';
import { back, dropFromStack, push, renameInStack, replaceTop, ROOT, type Screen } from './nav.ts';
import { inShell, installBridge, openPdf } from './bridge.ts';
import {
  getErrorBody,
  getErrorStatus,
  getPositions,
  getReview,
  getSyncStatus,
  listDrafts,
  localToday,
  rateReview,
  serverDraftStore,
  setHistoryWarningHandler,
  triggerSyncNow,
  type ReviewRating,
} from '../api/client.ts';
import { scanDrafts } from '../utils/drafts.ts';
import { SyncFailureWatch, outcomeOfError, outcomeOfSummary, type SyncNotice } from '../utils/syncFailures.ts';
import { idbDraftStore } from '../utils/draftStoreIdb.ts';
import LibraryScreen from './LibraryScreen.tsx';
import ReaderScreen from './ReaderScreen.tsx';
import SearchScreen from './SearchScreen.tsx';
import SettingsScreen from './SettingsScreen.tsx';
import EditScreen from './EditScreen.tsx';
import TrashScreen from './TrashScreen.tsx';
import HistoryScreen from './HistoryScreen.tsx';
import FileActionSheet, { type FileChange } from './FileActionSheet.tsx';
import ReviewBar from './ReviewBar.tsx';
import RecoveryPrompt from './RecoveryPrompt.tsx';
import { phoneJournal, postponedDrafts, readNoteForDraft, recoveryQueue, removeDraft } from './noteStore.ts';
import { closeTopLayer, phoneBackLayers, useBackLayer } from './backLayers.ts';
import { rememberOpened } from './recents.ts';
import './mobile.css';

function screenTitle(s: Screen): string {
  const m = t();
  switch (s.kind) {
    case 'library':
      return s.folder ? s.folder.split('/').pop() || m.mobileLibrary : m.mobileLibrary;
    case 'reader':
      return s.path.split('/').pop() || m.mobileReader;
    case 'edit':
      return m.mobileEdit;
    case 'search':
      return m.mobileSearch;
    case 'settings':
      return m.mobileSettings;
    case 'trash':
      return m.mobileTrash;
    case 'history':
      return m.mobileHistory;
  }
}

function fileKindOf(path: string): 'md' | 'html' | 'pdf' {
  const lower = path.toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  return 'md';
}

/** The phone UI: a screen stack with the system back button handled here. */
export default function MobileApp() {
  const [stack, setStack] = useState<Screen[]>(ROOT);
  const stackRef = useRef(stack);
  stackRef.current = stack;

  const setStackNow = useCallback((next: Screen[]) => {
    stackRef.current = next;
    setStack(next);
  }, []);

  /** A due PDF handed to the shell from the review card: rated when its viewer closes. */
  const [pendingReview, setPendingReview] = useState<string | null>(null);
  const pendingReviewRef = useRef<string | null>(null);
  const setPending = useCallback((path: string | null) => {
    pendingReviewRef.current = path;
    setPendingReview(path);
  }, []);
  const [pdfRateOpen, setPdfRateOpen] = useState<string | null>(null);

  const closePdfRate = useCallback(() => {
    setPdfRateOpen(null);
    setPending(null);
  }, [setPending]);
  // The PDF rating sheet is on top of the screen: back closes it first.
  useBackLayer(closePdfRate, Boolean(pdfRateOpen && pendingReview === pdfRateOpen));

  /** One step back, no questions asked. */
  const popScreen = useCallback((): boolean => {
    const r = back(stackRef.current);
    if (r.handled) setStackNow(r.stack);
    return r.handled;
  }, [setStackNow]);

  // The edit screen decides itself when it may be left (only once its text is on disk).
  const leaveGuardRef = useRef<((next?: Screen) => boolean) | null>(null);
  const setLeaveGuard = useCallback((guard: ((next?: Screen) => boolean) | null) => {
    leaveGuardRef.current = guard;
  }, []);

  /** Back button / back gesture. True = handled (also while the edit screen stays to save). */
  const goBack = useCallback((): boolean => {
    // A sheet or prompt over the screen closes first (newest first), then screens go back.
    if (closeTopLayer()) return true;
    const top = stackRef.current[stackRef.current.length - 1];
    if (top?.kind === 'edit' && leaveGuardRef.current) return leaveGuardRef.current();
    return popScreen();
  }, [popScreen]);

  // Lists are drawn again after a file change (the key of the library screen).
  const [libTick, setLibTick] = useState(0);
  /** A file or folder changed: open screens follow a rename or move, and leave a deleted one. */
  const applyChange = useCallback(
    (c: FileChange) => {
      if (c.kind === 'renamed') setStackNow(renameInStack(stackRef.current, c.from, c.to));
      else if (c.kind === 'deleted') setStackNow(dropFromStack(stackRef.current, c.path));
      setLibTick((n) => n + 1);
    },
    [setStackNow]
  );
  // Files added on the computer (USB cable, Files app) show up when the app comes back to the front,
  // or with the ↻ button in the library header (there is no pull-to-refresh).
  const refreshLists = useCallback(() => setLibTick((n) => n + 1), []);
  const syncConnectedRef = useRef(false);
  const lastBgSyncRef = useRef(0);
  // One notice when automatic sync keeps failing (3 in a row) or the Google sign-in was refused.
  const syncWatchRef = useRef(new SyncFailureWatch());
  const syncNoticeRef = useRef<(text: string) => void>(() => {});
  const runMobileBgSync = useCallback(
    async (reason?: 'poll') => {
      if (!syncConnectedRef.current || !navigator.onLine) return;
      lastBgSyncRef.current = Date.now();
      let notice: SyncNotice;
      try {
        const { summary } = await triggerSyncNow(reason);
        if (summary.downloaded > 0 || summary.conflicts > 0 || summary.trashed_local > 0) {
          refreshLists();
        }
        notice = syncWatchRef.current.record(outcomeOfSummary(summary));
      } catch (err) {
        // A single failure is usually a passing network hiccup: retried on the next trigger.
        notice = syncWatchRef.current.record(outcomeOfError(getErrorStatus(err), getErrorBody(err)));
      }
      if (notice === 'failing') syncNoticeRef.current(t().syncAutoFailing);
      else if (notice === 'reconnect') syncNoticeRef.current(t().syncAutoReconnect);
    },
    [refreshLists]
  );

  // Google Drive auto-sync on mobile: once at startup + 3-minute incremental poll while visible.
  useEffect(() => {
    let alive = true;
    let pollId: number | null = null;
    void getSyncStatus()
      .then((s) => {
        if (!alive) return;
        syncConnectedRef.current = s.connected;
        if (s.connected) void runMobileBgSync();
        pollId = window.setInterval(() => {
          if (document.hidden || !syncConnectedRef.current) return;
          void runMobileBgSync('poll');
        }, 3 * 60 * 1000);
      })
      .catch(() => {});
    return () => {
      alive = false;
      if (pollId !== null) window.clearInterval(pollId);
    };
  }, [runMobileBgSync]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (syncConnectedRef.current && Date.now() - lastBgSyncRef.current > 30_000) {
        void runMobileBgSync('poll');
      }
      // Only when the library is on top with no sheet open: a remount would close an open sheet
      // and drop a name the user was typing. The ↻ button still refreshes on demand.
      const top = stackRef.current[stackRef.current.length - 1];
      if (top && top.kind !== 'library') return;
      if (phoneBackLayers.size() > 0) return;
      refreshLists();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refreshLists, runMobileBgSync]);
  const [createSheet, setCreateSheet] = useState<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(id);
  }, [notice]);
  const notify = useCallback((text: string) => setNotice(text), []);
  syncNoticeRef.current = notify;

  // Start-up: kept unsaved text of any note of the notes folder ("저장하지 못한 글").
  useEffect(() => {
    let alive = true;
    void (async () => {
      await phoneJournal.idle();
      const found = await scanDrafts({
        listServer: listDrafts,
        idb: idbDraftStore,
        server: serverDraftStore,
        readNote: readNoteForDraft,
        remove: removeDraft,
        skip: (key) => postponedDrafts.has(key),
      }).catch(() => []);
      if (alive) recoveryQueue.add(found);
    })();
    return () => {
      alive = false;
    };
  }, []);

  /** PDFs open in the shell's own viewer at the page they were left on; no reader screen. */
  const openPdfFile = useCallback(
    async (path: string, fromReview?: boolean) => {
      if (!inShell()) {
        setNotice(t().mobilePdfOnPhone);
        return;
      }
      const positions = await getPositions(localToday()).catch(() => ({}) as Record<string, { page: number | null }>);
      rememberOpened(path);
      if (openPdf(path, positions[path]?.page ?? 0) === 'not-in-shell') setNotice(t().mobilePdfOnPhone);
      // No "viewer opened" signal comes back from the shell: pending is set right after the call
      // and cleared by the next open/close of a PDF.
      else setPending(fromReview ? path : null);
    },
    [setPending]
  );

  const go = useCallback(
    (s: Screen) => {
      // Going anywhere drops a PDF rating that was waiting (a review PDF sets it again below).
      setPdfRateOpen(null);
      setPending(null);
      if (s.kind === 'reader' && s.fileKind === 'pdf') {
        void openPdfFile(s.path, s.fromReview);
        return;
      }
      const next = push(stackRef.current, s);
      stackRef.current = next;
      setStack(next);
    },
    [openPdfFile, setPending]
  );

  /**
   * A rating from the review bar (reader, or the sheet after a PDF closed): saved, then the next
   * due item opens (a PDF goes to the shell again), or the library shows when none is left. A
   * file that is gone (409) is noted and skipped.
   */
  const rateReviewOf = useCallback(
    async (path: string, rating: ReviewRating, fromPdf: boolean): Promise<void> => {
      const cur = stackRef.current[stackRef.current.length - 1];
      const today = localToday();
      try {
        await rateReview(path, rating, today);
      } catch (err) {
        const status = getErrorStatus(err);
        if (status === 409) setNotice(t().reviewFileGone);
        else if (status !== 404) {
          // 404: no longer in the list (rated elsewhere), carry on with the next one.
          setNotice(t().reviewRateFailed((err as Error).message));
          return;
        }
      }
      if (fromPdf) {
        setPdfRateOpen(null);
        setPending(null);
      }
      let next: { path: string; kind: string } | undefined;
      try {
        next = (await getReview(today)).due.find((i) => i.path !== path);
      } catch {
        next = undefined;
      }
      if (stackRef.current[stackRef.current.length - 1] !== cur) {
        // The user went elsewhere meanwhile: no next item, just show the new state when back.
        setLibTick((n) => n + 1);
        return;
      }
      const nextKind = next ? fileKindOf(next.path) : null;
      if (next && nextKind && nextKind !== 'pdf') {
        const screen: Screen = { kind: 'reader', path: next.path, fileKind: nextKind, fromReview: true };
        setStackNow(fromPdf ? push(stackRef.current, screen) : replaceTop(stackRef.current, screen));
        return;
      }
      if (!fromPdf) {
        const r = back(stackRef.current);
        setStackNow(r.handled ? r.stack : ROOT);
      }
      setLibTick((n) => n + 1);
      if (next) void openPdfFile(next.path, true);
    },
    [setStackNow, setPending, openPdfFile]
  );
  const rateCurrent = useCallback(
    async (rating: ReviewRating): Promise<void> => {
      const cur = stackRef.current[stackRef.current.length - 1];
      if (cur?.kind === 'reader') await rateReviewOf(cur.path, rating, false);
    },
    [rateReviewOf]
  );

  /** The edit screen leaves (its text is safe), then `next` opens if given. */
  const leaveEdit = useCallback(
    (next?: Screen) => {
      popScreen();
      if (next) go(next);
    },
    [popScreen, go]
  );

  useEffect(
    () =>
      installBridge({
        back: goBack,
        pdfClosed: (p) => {
          // Only the PDF handed over from the review card gets the rating sheet.
          if (pendingReviewRef.current === p.path) setPdfRateOpen(p.path);
          else setPending(null);
        },
        open: (path) => {
          // A file from outside (share / "open with"): no PDF rating is waiting any more.
          setPdfRateOpen(null);
          setPending(null);
          const next: Screen = { kind: 'reader', path, fileKind: fileKindOf(path) };
          const top = stackRef.current[stackRef.current.length - 1];
          // While editing: save first (or keep the text as unsaved text), then open the file.
          if (top?.kind === 'edit' && leaveGuardRef.current) leaveGuardRef.current(next);
          else go(next);
        },
      }),
    [goBack, go, setPending]
  );

  // Saves, renames and deletes that couldn't keep an earlier version say so once per run.
  useEffect(() => {
    setHistoryWarningHandler(() => setNotice(t().historyKeepFailedToast));
    return () => setHistoryWarningHandler(null);
  }, []);

  const top = stack[stack.length - 1] ?? ROOT[0];
  const m = t();
  // Later tasks replace the placeholder body per screen kind.

  const noticeBar = notice ? (
    <div className="mtl-mobile__notice" role="status" data-testid="mobile-notice">
      {notice}
    </div>
  ) : null;

  const recovery = <RecoveryPrompt onRestored={() => setLibTick((n) => n + 1)} notify={notify} />;

  if (top.kind === 'edit') {
    return (
      <div className="mtl-mobile" data-testid="mobile-app">
        {noticeBar}
        <EditScreen
          key={top.path}
          path={top.path}
          setLeaveGuard={setLeaveGuard}
          onLeave={leaveEdit}
          onReplacePath={(next) => setStackNow(renameInStack(stackRef.current, top.path, next))}
          notify={notify}
        />
      </div>
    );
  }

  if (top.kind === 'reader' && top.fileKind !== 'pdf') {
    return (
      <div className="mtl-mobile" data-testid="mobile-app">
        {noticeBar}
        <ReaderScreen
          key={top.path}
          path={top.path}
          fileKind={top.fileKind}
          go={go}
          onBack={() => goBack()}
          onChanged={applyChange}
          notify={notify}
          onRate={top.fromReview ? rateCurrent : undefined}
        />
        {recovery}
      </div>
    );
  }

  return (
    <div className="mtl-mobile" data-testid="mobile-app">
      {noticeBar}
      <header className="mtl-mobile__bar">
        {stack.length > 1 || (top.kind === 'library' && top.folder) ? (
          <button type="button" className="mtl-mobile__btn" aria-label={m.mobileBack} onClick={() => goBack()}>
            {m.mobileBack}
          </button>
        ) : null}
        <h1 className="mtl-mobile__title">{screenTitle(top)}</h1>
        {top.kind === 'library' ? (
          <button
            type="button"
            className="mtl-mobile__btn"
            aria-label={m.mobileRefresh}
            title={m.mobileRefresh}
            onClick={refreshLists}
            data-testid="library-refresh"
          >
            ↻
          </button>
        ) : null}
        {top.kind === 'library' ? (
          <button
            type="button"
            className="mtl-mobile__btn"
            aria-label={m.mobileAddNew}
            onClick={() => setCreateSheet(top.folder ?? '')}
            data-testid="library-add"
          >
            ＋
          </button>
        ) : null}
        {top.kind === 'library' && !top.folder ? (
          <>
            <button type="button" className="mtl-mobile__btn" aria-label={m.mobileTrash} onClick={() => go({ kind: 'trash' })} data-testid="open-trash">
              🗑
            </button>
            <button type="button" className="mtl-mobile__btn" aria-label={m.mobileSettings} onClick={() => go({ kind: 'settings' })}>
              ⚙
            </button>
          </>
        ) : null}
      </header>
      <main className="mtl-mobile__body">
        {top.kind === 'library' ? (
          <LibraryScreen key={`${top.folder ?? ''}|${libTick}`} folder={top.folder} go={go} onChanged={applyChange} notify={notify} />
        ) : top.kind === 'search' ? (
          <SearchScreen go={go} />
        ) : top.kind === 'settings' ? (
          <SettingsScreen
            onSynced={() => {
              syncConnectedRef.current = true;
              refreshLists();
            }}
          />
        ) : top.kind === 'trash' ? (
          <TrashScreen key={libTick} go={go} notify={notify} />
        ) : top.kind === 'history' ? (
          <HistoryScreen key={top.path} path={top.path} notify={notify} />
        ) : (
          m.mobilePlaceholder
        )}
      </main>
      {createSheet !== null ? (
        <FileActionSheet
          target={{ type: 'folder', path: createSheet }}
          onClose={() => setCreateSheet(null)}
          onChanged={applyChange}
          go={go}
          notify={notify}
        />
      ) : null}
      {recovery}
      {pdfRateOpen && pendingReview === pdfRateOpen ? (
        <div className="mtl-sheet__backdrop" data-testid="pdf-review-sheet" onClick={closePdfRate}>
          <div className="mtl-sheet" role="dialog" aria-label={m.reviewBarLabel} onClick={(e) => e.stopPropagation()}>
            <p className="mtl-sheet__title">{pdfRateOpen.split('/').pop()}</p>
            <ReviewBar busy={false} onRate={(r) => void rateReviewOf(pdfRateOpen, r, true)} />
            <button
              type="button"
              className="mtl-mobile__btn mtl-mobile__btn--wide"
              onClick={closePdfRate}
            >
              {m.mobileClose}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
