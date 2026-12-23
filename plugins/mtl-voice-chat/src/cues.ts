// Earcons, so the state can be heard without looking: listening = one high beep, thinking = two low beeps.
import type { Cues } from './session.ts';

const VOLUME = 0.15;

export class BeepCues implements Cues {
  private ctx: AudioContext;

  /** `ctx` is created in the click that starts the chat (Safari) and is owned by the caller. */
  constructor(ctx: AudioContext) {
    this.ctx = ctx;
  }

  listening(): void {
    this.beep(880, 0.08, 0);
  }

  thinking(): void {
    this.beep(440, 0.06, 0);
    this.beep(440, 0.06, 0.12);
  }

  private beep(freq: number, seconds: number, delay: number): void {
    const ctx = this.ctx;
    if (ctx.state === 'closed') return;
    try {
      const t0 = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      // Short fade in/out: no click at the edges.
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(VOLUME, t0 + 0.01);
      gain.gain.setValueAtTime(VOLUME, t0 + seconds - 0.01);
      gain.gain.linearRampToValueAtTime(0, t0 + seconds);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + seconds);
      osc.onended = () => gain.disconnect();
    } catch {
      // A beep is only a hint; never break the chat over it.
    }
  }
}
