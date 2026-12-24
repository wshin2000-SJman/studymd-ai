import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../i18n/index.ts';
import { back, push, ROOT, type Screen } from './nav.ts';
import { inShell, installBridge, openPdf } from './bridge.ts';
import { getPositions, localToday } from '../api/client.ts';
import LibraryScreen from './LibraryScreen.tsx';
import ReaderScreen from './ReaderScreen.tsx';
import SearchScreen from './SearchScreen.tsx';
import SettingsScreen from './SettingsScreen.tsx';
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

  const goBack = useCallback((): boolean => {
    const r = back(stackRef.current);
    if (r.handled) {
      stackRef.current = r.stack;
      setStack(r.stack);
    }
    return r.handled;
  }, []);

  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(id);
  }, [notice]);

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

  useEffect(
    () =>
      installBridge({
        back: goBack,
        open: (path) => go({ kind: 'reader', path, fileKind: fileKindOf(path) }),
      }),
    [goBack, go]
  );

  const top = stack[stack.length - 1] ?? ROOT[0];
  const m = t();
  // Later tasks replace the placeholder body per screen kind.

  const noticeBar = notice ? (
    <div className="mtl-mobile__notice" role="status" data-testid="mobile-notice">
      {notice}
    </div>
  ) : null;

  if (top.kind === 'reader' && top.fileKind !== 'pdf') {
    return (
      <div className="mtl-mobile" data-testid="mobile-app">
        {noticeBar}
        <ReaderScreen key={top.path} path={top.path} fileKind={top.fileKind} go={go} onBack={() => goBack()} />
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
        {top.kind === 'library' && !top.folder ? (
          <button type="button" className="mtl-mobile__btn" aria-label={m.mobileSettings} onClick={() => go({ kind: 'settings' })}>
            ⚙
          </button>
        ) : null}
      </header>
      <main className="mtl-mobile__body">
        {top.kind === 'library' ? (
          <LibraryScreen key={top.folder ?? ''} folder={top.folder} go={go} />
        ) : top.kind === 'search' ? (
          <SearchScreen go={go} />
        ) : top.kind === 'settings' ? (
          <SettingsScreen />
        ) : (
          m.mobilePlaceholder
        )}
      </main>
    </div>
  );
}
