/** Talks to the Android shell (WebView). Outside the shell these calls are harmless. */

declare global {
  interface Window {
    /** The shell asks on the system back button; true = the app handled it. */
    mtlBack?: () => boolean;
    /** The shell opens a file it received (share sheet / "open with"). */
    mtlOpen?: (path: string) => void;
  }
}

export type BridgeStatus = 'ok' | 'not-in-shell';

export function inShell(ua: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean {
  return ua.includes('MTLAndroid');
}

function navigateShell(url: string): void {
  window.location.href = url;
}

/** Asks the shell to open a PDF (viewer opens at `page`). `not-in-shell` = show the notice. */
export function openPdf(path: string, page?: number): BridgeStatus {
  if (!inShell()) return 'not-in-shell';
  let url = 'mtl://pdf?path=' + encodeURIComponent(path);
  if (page !== undefined) url += '&page=' + page;
  navigateShell(url);
  return 'ok';
}

export function setKeepScreenOn(on: boolean): void {
  if (!inShell()) return;
  navigateShell('mtl://keep-screen-on?on=' + (on ? '1' : '0'));
}

/** Installs the shell hooks; returns a function that removes them. */
export function installBridge(handlers: { back: () => boolean; open: (path: string) => void }): () => void {
  window.mtlBack = handlers.back;
  window.mtlOpen = handlers.open;
  return () => {
    delete window.mtlBack;
    delete window.mtlOpen;
  };
}
