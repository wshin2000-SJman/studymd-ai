// Plays the answer's clips through one <audio> element (blob: URLs, revoked after each clip).
import type { Mouth } from './session.ts';
import { encodeWav } from './wav.ts';

export class AudioMouth implements Mouth {
  private el = new Audio();
  private url: string | null = null;
  private finish: (() => void) | null = null;

  /**
   * Call inside the click that starts the chat: Safari only lets an element play later
   * (after network waits) if it already played once in a user gesture.
   */
  unlock(): void {
    const silent = new Blob([encodeWav(new Float32Array(160), 16000) as BlobPart], { type: 'audio/wav' });
    this.setSrc(silent);
    const mine = this.url;
    const after = () => {
      if (this.url === mine && this.finish === null) this.release(); // a real clip may have started meanwhile
    };
    this.el.play().then(after, after);
  }

  play(audio: Blob, onStarted: () => void): Promise<void> {
    this.stopAll();
    return new Promise<void>((resolve, reject) => {
      const el = this.el;
      let started = false;
      const done = (err?: unknown) => {
        el.removeEventListener('playing', onPlaying);
        el.removeEventListener('ended', onEnded);
        el.removeEventListener('error', onError);
        if (this.finish === stop) this.finish = null;
        this.release();
        if (err) reject(err);
        else resolve();
      };
      const stop = () => done();
      const onPlaying = () => {
        if (started) return;
        started = true;
        onStarted();
      };
      const onEnded = () => done();
      const onError = () => done(new Error(el.error?.message || 'audio playback failed'));
      el.addEventListener('playing', onPlaying);
      el.addEventListener('ended', onEnded);
      el.addEventListener('error', onError);
      this.finish = stop;
      this.setSrc(audio);
      el.play().catch((e) => {
        if (this.finish === stop) done(e);
      });
    });
  }

  stopAll(): void {
    const f = this.finish;
    this.finish = null;
    this.el.pause();
    f?.();
    this.release();
  }

  private setSrc(b: Blob): void {
    this.release();
    this.url = URL.createObjectURL(b);
    this.el.src = this.url;
  }

  private release(): void {
    if (this.url === null) return;
    URL.revokeObjectURL(this.url);
    this.url = null;
    this.el.removeAttribute('src');
    this.el.load();
  }
}
