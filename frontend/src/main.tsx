import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { CrashScreen } from './components/CrashScreen';
import { initTheme } from './utils/theme';
import { installGlobalErrorReporting, setClientLogSender } from './utils/clientLog';
import { postClientLog } from './api/client';
import './index.css';

initTheme();
// Page errors (also from plugins) go to the app log, data/logs/app.log.
setClientLogSender(postClientLog);
installGlobalErrorReporting(window);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary name="app" fallback={(reset) => <CrashScreen reset={reset} />}>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
