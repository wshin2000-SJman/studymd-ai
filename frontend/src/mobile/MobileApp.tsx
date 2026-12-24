import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../i18n/index.ts';
import { back, push, ROOT, type Screen } from './nav.ts';
import { installBridge } from './bridge.ts';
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

  useEffect(
    () =>
      installBridge({
        back: goBack,
        open: (path) => {
          const next = push(stackRef.current, { kind: 'reader', path, fileKind: fileKindOf(path) });
          stackRef.current = next;
          setStack(next);
        },
      }),
    [goBack]
  );

  const top = stack[stack.length - 1] ?? ROOT[0];
  const m = t();
  // Later tasks replace the placeholder body per screen kind.

  return (
    <div className="mtl-mobile" data-testid="mobile-app">
      <header className="mtl-mobile__bar">
        {stack.length > 1 || (top.kind === 'library' && top.folder) ? (
          <button type="button" className="mtl-mobile__btn" aria-label={m.mobileBack} onClick={() => goBack()}>
            {m.mobileBack}
          </button>
        ) : null}
        <h1 className="mtl-mobile__title">{screenTitle(top)}</h1>
      </header>
      <main className="mtl-mobile__body">{m.mobilePlaceholder}</main>
    </div>
  );
}
