/**
 * Automatic Google Drive sync runs quietly (every 3 minutes, after saves, when the phone app comes
 * back). One failure is usually a passing network hiccup, but a sync that keeps failing must not
 * stay silent until someone opens the settings (audit M2). This counts the outcomes and says when
 * to show one notice.
 */

/** How a background sync attempt ended. */
export type SyncOutcome =
  /** Finished, every file synced. */
  | 'ok'
  /** Failed, or finished with some files that could not be synced. */
  | 'failed'
  /** Another sync was already running: says nothing about whether sync works. */
  | 'busy'
  /** Google no longer accepts the saved sign-in: the user has to connect again. */
  | 'reconnect';

export type SyncNotice = 'none' | 'failing' | 'reconnect';

/** Failures in a row before the notice. */
export const SYNC_FAILURES_BEFORE_NOTICE = 3;

export class SyncFailureWatch {
  private streak = 0;
  private told = false;
  private readonly limit: number;

  constructor(limit = SYNC_FAILURES_BEFORE_NOTICE) {
    this.limit = limit;
  }

  /** Records one attempt; returns which notice to show now (each at most once until a success). */
  record(outcome: SyncOutcome): SyncNotice {
    if (outcome === 'busy') return 'none';
    if (outcome === 'ok') {
      this.streak = 0;
      this.told = false;
      return 'none';
    }
    this.streak += 1;
    if (this.told) return 'none';
    if (outcome === 'reconnect') {
      this.told = true;
      return 'reconnect';
    }
    if (this.streak >= this.limit) {
      this.told = true;
      return 'failing';
    }
    return 'none';
  }
}

/** The outcome of a finished request (`failed` = number of files that could not be synced). */
export function outcomeOfSummary(summary: { failed?: number }): SyncOutcome {
  return (summary.failed ?? 0) > 0 ? 'failed' : 'ok';
}

/** The outcome of a failed request, from its HTTP status and the server's `reason`. */
export function outcomeOfError(status: number, body: unknown): SyncOutcome {
  const reason = (body as { reason?: unknown } | null | undefined)?.reason;
  if (status === 409 && reason === 'busy') return 'busy';
  if (reason === 'reconnect_needed') return 'reconnect';
  return 'failed';
}
