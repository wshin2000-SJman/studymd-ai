/**
 * Outcome of one note save:
 * - 'saved'   the note on disk now matches what was sent
 * - 'skipped' nothing to save, or the save no longer applies (another note is open,
 *             the note was deleted, the same text is already saved)
 * - 'failed'  the save was tried and did not succeed
 */
export type SaveResult = 'saved' | 'skipped' | 'failed';

/**
 * Runs jobs strictly one at a time, in the order they were enqueued.
 *
 * `enqueue` claims a place synchronously, so two callers can never start
 * together (unlike "wait for the running save, then start", where both
 * waiters can wake up in the same tick). A job that throws or rejects only
 * fails its own caller; the next job still runs.
 */
export class SaveQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  /** True while any job is queued or running. */
  get busy(): boolean {
    return this.pending > 0;
  }

  enqueue<T>(job: () => T | Promise<T>): Promise<T> {
    this.pending += 1;
    const run = this.tail.then(job);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.tail = settled.then(() => {
      this.pending -= 1;
    });
    return run;
  }

  /** Resolves once every job enqueued so far has finished (whether it failed or not). */
  idle(): Promise<void> {
    return this.tail;
  }
}
