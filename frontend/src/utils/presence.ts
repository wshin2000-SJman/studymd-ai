/**
 * The presence connection (S-M7): while this window is open it keeps `GET /api/presence` open,
 * so the server knows a window is there even when the page's timers are paused (frozen tab,
 * sleeping laptop, Modern Standby). The 30 s heartbeat (`/api/health`) keeps running beside it.
 *
 * - When the stream ends or breaks (the server stopped, the laptop woke up after the server was
 *   closed), it connects again: at once, then after 1, 2, 4, 8 and at most 15 seconds.
 * - Two failed connections in a row (no answer at all) report the server as gone (the page then
 *   shows its "the app has closed" notice); a working connection clears that again. A 401 (the
 *   app was restarted) goes through the normal API path, which handles relaunching.
 * - `wake()` (the window became visible again) tries at once instead of waiting.
 * - Only one window per site holds the connection (`lock`, Web Locks): browsers allow few open
 *   connections per site, and one open window is enough to keep the server running.
 * - Only a window with a working token keeps the lock: a 401/403/429 answer gives it up and asks
 *   for it again after the wait, so a waiting window that can connect gets it first. A window whose
 *   app was restarted (relaunch banner) calls `stop()`.
 */

export interface PresenceOptions {
  /** Opens the stream (with the session token). */
  open: (signal: AbortSignal) => Promise<Response>;
  /** True: the server can't be reached; false: it answered again. */
  onGone: (gone: boolean) => void;
  /** Runs `body` while holding the site-wide presence lock; resolves when `body` ends or `signal` aborts. */
  lock?: (signal: AbortSignal, body: () => Promise<void>) => Promise<void>;
  /** Waits between attempts (ms). */
  retryMs?: number[];
  /** A connection with no data (not even the server's 15 s ping) for this long is reopened. */
  silentMs?: number;
}

const DEFAULT_RETRY_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000];
const DEFAULT_SILENT_MS = 45_000;

/** Answers that mean "this window can't hold the connection" (old token, too many windows). */
const REFUSED = new Set([401, 403, 429]);

type Outcome = 'open' | 'failed' | 'refused';

export class Presence {
  private readonly opts: PresenceOptions;
  private stopped = false;
  private running = false;
  private failures = 0;
  private attempt = 0;
  private current: AbortController | null = null;
  private readonly stopAll = new AbortController();
  private wakeUp: (() => void) | null = null;
  /** Connections opened so far (tests). */
  opened = 0;

  constructor(opts: PresenceOptions) {
    this.opts = opts;
  }

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    void this.run().catch(() => undefined);
  }

  /** Holds the lock while connecting; a refusal leaves it, waits, and asks for it again. */
  private async run(): Promise<void> {
    while (!this.stopped) {
      let refused = false;
      const body = async () => {
        refused = await this.loop();
      };
      if (this.opts.lock) await this.opts.lock(this.stopAll.signal, body);
      else await body();
      if (!refused || this.stopped) return;
      await this.wait(this.nextDelay());
    }
  }

  private nextDelay(): number {
    const retry = this.opts.retryMs ?? DEFAULT_RETRY_MS;
    const delay = retry[Math.min(this.attempt, retry.length - 1)];
    this.attempt += 1;
    return delay;
  }

  stop(): void {
    this.stopped = true;
    this.stopAll.abort();
    this.current?.abort();
    this.wakeUp?.();
  }

  /** The window is back (visible, online): try now instead of waiting. */
  wake(): void {
    // The try that follows is immediate; if it fails, the next one is 1 s later.
    this.attempt = 1;
    this.wakeUp?.();
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wakeUp = () => {
        this.wakeUp = null;
        done();
      };
    });
  }

  /** Connects again and again; true when it stopped because the server refused this window. */
  private async loop(): Promise<boolean> {
    while (!this.stopped) {
      // After a refusal the wait already happened outside the lock.
      const delay = this.refusedBefore ? 0 : this.nextDelay();
      this.refusedBefore = false;
      if (delay > 0) await this.wait(delay);
      if (this.stopped) return false;
      const outcome = await this.connectOnce();
      if (outcome === 'open') this.attempt = 1; // it worked: the next try is 1 s after it ends
      if (outcome === 'refused') {
        this.refusedBefore = true;
        return true;
      }
    }
    return false;
  }

  private refusedBefore = false;

  /** One connection, until it ends. */
  private async connectOnce(): Promise<Outcome> {
    const ac = new AbortController();
    this.current = ac;
    let res: Response;
    try {
      res = await this.opts.open(ac.signal);
    } catch {
      if (this.stopped) return 'failed';
      this.failures += 1;
      if (this.failures >= 2) this.opts.onGone(true);
      return 'failed';
    }
    // Any answer means the server is there.
    this.failures = 0;
    this.opts.onGone(false);
    if (REFUSED.has(res.status)) {
      void res.body?.cancel().catch(() => undefined);
      return 'refused';
    }
    if (!res.ok || !res.body) return 'failed';
    this.opened += 1;
    const reader = res.body.getReader();
    // Stopping or going silent ends the read at once.
    ac.signal.addEventListener('abort', () => void reader.cancel().catch(() => undefined));
    const silentMs = this.opts.silentMs ?? DEFAULT_SILENT_MS;
    let silent: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      if (silent !== null) clearTimeout(silent);
      silent = setTimeout(() => ac.abort(), silentMs);
    };
    try {
      arm();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
        arm();
      }
    } catch {
      // Broken or aborted: connect again.
    } finally {
      if (silent !== null) clearTimeout(silent);
      ac.abort();
    }
    return 'open';
  }
}

/** Web Locks when the browser has them (one presence connection per site), else no lock. */
export function browserPresenceLock(): PresenceOptions['lock'] {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks?.request) return undefined;
  return (signal, body) =>
    locks.request('mtl-presence', { signal }, () => body()).then(
      () => undefined,
      () => undefined
    );
}
