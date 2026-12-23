/**
 * Page errors to the app's log file (S-M5): `window.onerror`, `unhandledrejection` and the
 * error boundaries send one line to `POST /api/client-log`. The server rate-limits, caps and
 * redacts too; this side keeps the noise down (the same error repeating in a loop is sent once
 * a minute) and never sends more than the error itself: no note text, and only the path of the
 * page address (the launch link carries a secret in its query).
 */

export type ClientLogLevel = 'error' | 'warn' | 'info';

export interface ClientLogEntry {
  level: ClientLogLevel;
  message: string;
  stack?: string;
  url?: string;
}

export const MAX_MESSAGE_CHARS = 2000;
export const MAX_STACK_CHARS = 4000;
const PER_MINUTE = 20;
const SAME_AGAIN_AFTER_MS = 60_000;

/** Only the path of a page address: no origin, query or fragment. */
export function pathOnly(url: string): string {
  try {
    return new URL(url, 'http://x').pathname;
  } catch {
    return '';
  }
}

function cut(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…(cut)` : s;
}

/** A thrown value that is not an Error keeps at most this many characters of String(value). */
export const NON_ERROR_CHARS = 200;

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v !== 'object') return typeof v;
  try {
    const name = (v as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === 'string' && name ? name : 'Object';
  } catch {
    return 'Object';
  }
}

/** One log line from anything thrown (an Error, a string, an object). */
export function entryFromError(err: unknown, where: string, level: ClientLogLevel = 'error'): ClientLogEntry {
  let message: string;
  let stack: string | undefined;
  if (err instanceof Error) {
    message = `${err.name}: ${err.message}`;
    stack = err.stack;
  } else {
    // Anything else (a plugin may reject with `{ content, … }`): only its type and a short
    // String(value). Never JSON.stringify: the fields could be note text.
    let text: string;
    try {
      text = String(err);
    } catch {
      text = '(unprintable)';
    }
    message = `${typeName(err)}: ${cut(text, NON_ERROR_CHARS)}`;
  }
  return {
    level,
    message: cut(`${where}: ${message}`, MAX_MESSAGE_CHARS),
    stack: stack ? cut(stack, MAX_STACK_CHARS) : undefined,
  };
}

/**
 * A reporter that drops repeats of the same message within a minute and keeps to 20 lines a
 * minute. `send` must never throw (it is fire-and-forget).
 */
export function createClientLogger(
  send: (e: ClientLogEntry) => void,
  now: () => number = () => Date.now(),
  pageUrl: () => string = () => (typeof location !== 'undefined' ? location.href : '')
): (e: ClientLogEntry) => boolean {
  const lastSent = new Map<string, number>();
  let windowStart = 0;
  let count = 0;
  return (e) => {
    const t = now();
    if (t - windowStart >= 60_000) {
      windowStart = t;
      count = 0;
    }
    const prev = lastSent.get(e.message);
    if (prev !== undefined && t - prev < SAME_AGAIN_AFTER_MS) return false;
    if (count >= PER_MINUTE) return false;
    count += 1;
    lastSent.set(e.message, t);
    if (lastSent.size > 200) lastSent.clear();
    try {
      send({ ...e, url: pathOnly(pageUrl()) });
    } catch {
      /* logging must never break the page */
    }
    return true;
  };
}

let reporter: ((e: ClientLogEntry) => boolean) | null = null;

/** Sets where lines go (App wires this to the API client). */
export function setClientLogSender(send: (e: ClientLogEntry) => void): void {
  reporter = createClientLogger(send);
}

export function reportClientError(err: unknown, where: string, level: ClientLogLevel = 'error'): void {
  reporter?.(entryFromError(err, where, level));
}

interface ErrorTarget {
  addEventListener(type: string, fn: (ev: unknown) => void): void;
  removeEventListener(type: string, fn: (ev: unknown) => void): void;
}

/** `window.onerror` and `unhandledrejection` -> the log. Returns a function that removes them. */
export function installGlobalErrorReporting(
  target: ErrorTarget,
  report: (err: unknown, where: string) => void = reportClientError
): () => void {
  const onError = (ev: unknown) => {
    const e = ev as { error?: unknown; message?: string; filename?: string; lineno?: number; colno?: number };
    const at = e.filename ? ` (${pathOnly(e.filename)}:${e.lineno ?? 0}:${e.colno ?? 0})` : '';
    report(e.error ?? `${e.message ?? 'unknown error'}${at}`, 'window.onerror');
  };
  const onRejection = (ev: unknown) => {
    report((ev as { reason?: unknown }).reason ?? 'unknown rejection', 'unhandledrejection');
  };
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
  };
}
