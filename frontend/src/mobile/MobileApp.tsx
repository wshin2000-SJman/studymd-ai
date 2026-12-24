import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../i18n/index.ts';
import { back, dropFromStack, push, renameInStack, replaceTop, ROOT, type Screen } from './nav.ts';
import { inShell, installBridge, openPdf } from './bridge.ts';
import {
  getErrorStatus,
  getPositions,
  getReview,
  listDrafts,
  localToday,
  rateReview,
  serverDraftStore,
  setHistoryWarningHandler,
  type ReviewRating,
} from '../api/client.ts';
import { scanDrafts } from '../utils/drafts.ts';
import { idbDraftStore } from '../utils/draftStoreIdb.ts';
import LibraryScreen from './LibraryScreen.tsx';
import ReaderScreen from './ReaderScreen.tsx';
import SearchScreen from './SearchScreen.tsx';
import SettingsScreen from './SettingsScreen.tsx';
import EditScreen from './EditScreen.tsx';
import TrashScreen from './TrashScreen.tsx';
import HistoryScreen from './HistoryScreen.tsx';
import FileActionSheet, { type FileChange } from './FileActionSheet.tsx';
import RecoveryPrompt from './RecoveryPrompt.tsx';
import { phoneJournal, postponedDrafts, readNoteForDraft, recoveryQueue, removeDraft } from './noteStore.ts';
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
  const [createSheet, setCreateSheet] = useState<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(id);
  }, [notice]);
  const notify = useCallback((text: string) => setNotice(text), []);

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
  const openPdfFile = useCallback(async (path: string) => {
    if (!inShell()) {
      setNotice(t().mobilePdfOnPhone);
      return;
    }
    const positions = await getPositions(localToday()).catch(() => ({}) as Record<string, { page: number | null }>);
    if (openPdf(path, positions[path]?.page ?? 0) === 'not-in-shell') setNotice(t().mobilePdfOnPhone);
  }, []);

  const go = useCallback(
    (s: Screen) => {
      if (s.kind === 'reader' && s.fileKind === 'pdf') {
        void openPdfFile(s.path);
        return;
      }
      const next = push(stackRef.current, s);
      stackRef.current = next;
      setStack(next);
    },
    [openPdfFile]
  );

  /**
   * A rating from the review bar: saved, then the next due item opens in place of this one, or
   * the library when none is left. A file that is gone (409) is noted and skipped.
   */
  const rateCurrent = useCallback(
    async (rating: ReviewRating): Promise<void> => {
      const cur = stackRef.current[stackRef.current.length - 1];
      if (cur?.kind !== 'reader') return;
      const today = localToday();
      try {
        await rateReview(cur.path, rating, today);
      } catch (err) {
        const status = getErrorStatus(err);
        if (status === 409) setNotice(t().reviewFileGone);
        else if (status !== 404) {
          // 404: no longer in the list (rated elsewhere), carry on with the next one.
          setNotice(t().reviewRateFailed((err as Error).message));
          return;
        }
      }
      let next: { path: string; kind: string } | undefined;
      try {
        next = (await getReview(today)).due.find((i) => i.path !== cur.path && i.kind !== 'pdf');
      } catch {
        next = undefined;
      }
      if (stackRef.current[stackRef.current.length - 1] !== cur) return; // the user went elsewhere meanwhile
      if (next) {
        setStackNow(replaceTop(stackRef.current, { kind: 'reader', path: next.path, fileKind: fileKindOf(next.path), fromReview: true }));
      } else {
        const r = back(stackRef.current);
        setStackNow(r.handled ? r.stack : ROOT);
        setLibTick((n) => n + 1);
      }
    },
    [setStackNow]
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
        open: (path) => {
          const next: Screen = { kind: 'reader', path, fileKind: fileKindOf(path) };
          const top = stackRef.current[stackRef.current.length - 1];
          // While editing: save first (or keep the text as unsaved text), then open the file.
          if (top?.kind === 'edit' && leaveGuardRef.current) leaveGuardRef.current(next);
          else go(next);
        },
      }),
    [goBack, go]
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
          <SettingsScreen />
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
    </div>
  );
}
