import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { CrashScreen } from './components/CrashScreen';
import { initTheme } from './utils/theme';
import { installGlobalErrorReporting, setClientLogSender } from './utils/clientLog';
import { getUiState, postClientLog, putUiState } from './api/client';
import { LANGUAGE_KEY, UiStateSync, startUiStateSync } from './utils/uiState';
import { setLang } from './i18n/index.ts';
import './index.css';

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
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary name="app" fallback={(reset) => <CrashScreen reset={reset} />}>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  );
}

void boot();
