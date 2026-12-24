/** Talks to the Android shell (WebView). Outside the shell these calls are harmless. */
import { localToday, putPosition } from '../api/client.ts';

declare global {
  interface Window {
    /** The shell asks on the system back button; true = the app handled it. */
    mtlBack?: () => boolean;
    /** The shell opens a file it received (share sheet / "open with"). */
    mtlOpen?: (path: string) => void;
    /** The shell's PDF viewer closed: remember the page it was on. */
    mtlPdfClosed?: (arg: unknown) => void;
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

/** The `{path, page}` the shell sends when its PDF viewer closes, or null when it is not that. */
export function parsePdfClosed(arg: unknown): { path: string; page: number } | null {
  if (!arg || typeof arg !== 'object') return null;
  const { path, page } = arg as { path?: unknown; page?: unknown };
  if (typeof path !== 'string' || path === '') return null;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 0) return null;
  return { path, page };
}

function pdfClosed(arg: unknown, after?: (p: { path: string; page: number }) => void): void {
  const p = parsePdfClosed(arg);
  if (!p) return;
  void putPosition({ path: p.path, pos: 0, page: p.page, today: localToday() }).catch(() => {});
  after?.(p);
}

/** Installs the shell hooks; returns a function that removes them. */
export function installBridge(handlers: {
  back: () => boolean;
  open: (path: string) => void;
  /** After the page was saved: the PDF viewer closed on this file. */
  pdfClosed?: (p: { path: string; page: number }) => void;
}): () => void {
  window.mtlBack = handlers.back;
  window.mtlOpen = (path) => {
    // The shell is outside our control: only a non-empty string is a path.
    if (typeof path !== 'string' || path === '') return;
    handlers.open(path);
  };
  window.mtlPdfClosed = (arg) => pdfClosed(arg, handlers.pdfClosed);
  return () => {
    delete window.mtlBack;
    delete window.mtlOpen;
    delete window.mtlPdfClosed;
  };
}
