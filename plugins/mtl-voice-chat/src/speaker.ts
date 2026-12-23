import type { MtlHost } from './hostTypes.ts';

export interface Mouth {
  /** Resolves when that clip finished or was stopped. */
  play(audio: Blob, onStarted: () => void): Promise<void>;
  stopAll(): void;
}

/** How many speak requests may run ahead of the clip being played. */
const AHEAD = 2;

/**
 * Plays one answer: text chunks go to `speak` in order (at most 2 ahead of
 * the clip playing) and are played one after another. A chunk counts as
 * spoken when its clip starts; `spoken` keeps each chunk's raw text (for the note).
 */
export class Speaker {
  readonly spoken: string[] = [];
  private chunks: string[] = [];
  private raws: string[] = [];
  private blobs: (Promise<Blob> | undefined)[] = [];
  private cur = 0;
  private ended = false;
  private wake: (() => void) | null = null;

  private speak: MtlHost['api']['speak'];
  private mouth: Mouth;
  private signal: AbortSignal;
  private onStarted: () => void;

  constructor(speak: MtlHost['api']['speak'], mouth: Mouth, signal: AbortSignal, onStarted: () => void) {
    this.speak = speak;
    this.mouth = mouth;
    this.signal = signal;
    this.onStarted = onStarted;
    signal.addEventListener('abort', () => this.poke());
  }

  /** `text` is read aloud; `raw` (default: the same) is what `spoken` records. */
  add(text: string, raw: string = text): void {
    this.chunks.push(text);
    this.raws.push(raw);
    this.prefetch();
    this.poke();
  }

  /** True when no more chunks will come and every chunk's clip has started. */
  allStarted(): boolean {
    return this.ended && this.spoken.length === this.chunks.length;
  }

  /** No more chunks will come. */
  end(): void {
    this.ended = true;
    this.poke();
  }

  /** Plays every chunk; resolves when all were played or the signal aborted. Rejects if `speak` fails. */
  async run(): Promise<void> {
    for (this.cur = 0; ; this.cur++) {
      while (this.cur >= this.chunks.length) {
        if (this.ended || this.signal.aborted) return;
        await new Promise<void>((r) => (this.wake = r));
      }
      if (this.signal.aborted) return;
      this.prefetch();
      const blob = await this.blobs[this.cur]!; // prefetch() just requested it
      if (this.signal.aborted) return;
      const text = this.raws[this.cur];
      await this.mouth.play(blob, () => {
        if (this.signal.aborted) return;
        this.spoken.push(text);
        this.onStarted();
      });
      if (this.signal.aborted) return;
    }
  }

  private prefetch(): void {
    const last = Math.min(this.cur + AHEAD, this.chunks.length - 1);
    for (let j = this.cur; j <= last; j++) {
      if (this.blobs[j]) continue;
      const p = this.speak(this.chunks[j], this.signal);
      p.catch(() => {}); // a clip never played after an abort must not be an unhandled rejection
      this.blobs[j] = p;
    }
  }

  private poke(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }
}
