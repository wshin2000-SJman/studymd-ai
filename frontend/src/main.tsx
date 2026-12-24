import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { CrashScreen } from './components/CrashScreen';
import { initTheme } from './utils/theme';
import { installGlobalErrorReporting, setClientLogSender } from './utils/clientLog';
import { getCapabilities, getUiState, postClientLog, putUiState } from './api/client';
import { LANGUAGE_KEY, UiStateSync, startUiStateSync } from './utils/uiState';
import { setLang } from './i18n/index.ts';
import './index.css';

// Phone UI is its own chunk: the desktop start never downloads it.
const MobileApp = React.lazy(() => import('./mobile/MobileApp'));

initTheme();
// Page errors (also from plugins) go to the app log, data/logs/app.log.
setClientLogSender(postClientLog);
installGlobalErrorReporting(window);

/** Settings the page already uses, re-read after the server's copy came in. */
function applyPulled(keys: string[]): void {
  initTheme();
  if (keys.includes(LANGUAGE_KEY)) {
    const l = localStorage.getItem(LANGUAGE_KEY);
    if (l === 'ko' || l === 'en') setLang(l);
  }
}

async function boot(): Promise<void> {
  // Chat history and preferences from the server first, so a start on another port looks the
  // same (S-M4). The relaunch page never gets here without a token: that only shows the page.
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    storage = null;
  }
  if (storage) {
    const sync = new UiStateSync(storage, { get: getUiState, put: putUiState });
    await startUiStateSync(sync, applyPulled).catch(() => undefined);
  }
  // The session token exists by now (the calls above trade the launch code; if there was no
  // storage, the first API call below does). Any failure (old server, network) = desktop UI.
  // Never a blank page: no answer within 3 s counts as a failure.
  const askMobile = async (): Promise<boolean> =>
    (await Promise.race([
      getCapabilities(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('capabilities timeout')), 3000)),
    ])).mobile === true;
  // Inside the Android shell (its user agent says MTLAndroid; checked inline so the entry chunk
  // never imports mobile/) a failure is asked once more, then counts as the phone UI: the
  // desktop UI has no use there. Anywhere else a failure (old server, network) = desktop UI.
  const inAndroidShell = navigator.userAgent.includes('MTLAndroid');
  let mobile = false;
  try {
    mobile = await askMobile();
  } catch {
    if (inAndroidShell) {
      try {
        mobile = await askMobile();
      } catch {
        mobile = true;
      }
    } else {
      mobile = false;
    }
  }
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary name="app" fallback={(reset) => <CrashScreen reset={reset} />}>
        {mobile ? (
          <React.Suspense fallback={null}>
            <MobileApp />
          </React.Suspense>
        ) : (
          <App />
        )}
      </ErrorBoundary>
    </React.StrictMode>
  );
}

void boot();
