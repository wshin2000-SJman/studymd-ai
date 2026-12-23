import type { MtlHost } from './hostTypes.ts';
import { str } from './i18n.ts';
import type { Lang, StrKey } from './i18n.ts';
import type { NoteWriter } from './noteWriter.ts';
import { SentenceSplitter } from './sentences.ts';
import { Speaker } from './speaker.ts';
import type { Mouth } from './speaker.ts';
import { isEndCommand } from './endCommand.ts';
import { encodeWav } from './wav.ts';
import { summaryPrompt } from './transcript.ts';
import type { Turn } from './transcript.ts';

export type { Mouth } from './speaker.ts';

export type State = 'idle' | 'starting' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'ending' | 'ended';

export interface Ears {
  start(h: { onSpeechStart(): void; onSpeechEnd(samples: Float32Array): void }): Promise<void>;
  stop(): void;
}

/** Earcons. */
export interface Cues {
  listening(): void;
  thinking(): void;
}

export interface SessionDeps {
  api: MtlHost['api'];
  ears: Ears;
  mouth: Mouth;
  cues: Cues;
  writer: NoteWriter;
  lang: Lang;
  bargeIn: boolean;
  notify(m: string): void;
  onState(s: State, last?: { me?: string; ai?: string }): void;
}

type Msg = { role: 'user' | 'assistant'; content: string };

/** One question and answer in progress. */
type Run = { ac: AbortController; me: string | null; speaker: Speaker | null };

const CONTEXT_TURNS = 10;
const SAMPLE_RATE = 16000;
const MIN_CHARS = 2;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const toMessages = (turns: Turn[]): Msg[] =>
  turns.map((t) => ({ role: t.role === 'me' ? 'user' : 'assistant', content: t.text }));

/** Streams one chat answer; resolves with the full text, rejects on error. */
function chat(
  api: MtlHost['api'],
  params: { messages: Msg[]; style?: 'voice' },
  onDelta: (d: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    api
      .streamChat(
        params,
        {
          onDelta: (d) => {
            text += d;
            onDelta(d);
          },
          onDone: () => resolve(text),
          onError: (e) => reject(new Error(e)),
        },
        signal,
      )
      .then(() => resolve(text), reject);
  });
}

/** Hands-free voice chat: listen → transcribe → answer aloud, turn after turn, then a summary. */
export class VoiceSession {
  private d: SessionDeps;
  private _state: State = 'idle';
  private turns: Turn[] = [];
  private run: Run | null = null;
  private stopping: Promise<void> | null = null;

  constructor(deps: SessionDeps) {
    this.d = deps;
  }

  get state(): State {
    return this._state;
  }

  async start(): Promise<void> {
    if (this._state !== 'idle') return;
    this.setState('starting');
    try {
      await this.d.ears.start({
        onSpeechStart: () => this.onSpeechStart(),
        onSpeechEnd: (s) => this.onSpeechEnd(s),
      });
    } catch (e) {
      if (!this.isStarting()) return; // stopped meanwhile
      this.d.notify(`${str(this.d.lang, 'startFailed')}: ${errText(e)}`);
      this.setState('ended');
      return;
    }
    if (!this.isStarting()) {
      this.d.ears.stop(); // stop() came while the mic was opening
      return;
    }
    this.toListening();
  }

  /** Ends the chat: stops everything, saves what was said, writes the summary. Safe to call any time. */
  stop(): Promise<void> {
    if (!this.stopping) this.stopping = this.doStop();
    return this.stopping;
  }

  private async doStop(): Promise<void> {
    if (this._state === 'idle' || this._state === 'ended') {
      this.setState('ended');
      return;
    }
    this.setState('ending');
    this.d.ears.stop();
    const r = this.run;
    this.run = null;
    r?.ac.abort();
    this.d.mouth.stopAll();
    if (r) this.keepPartial(r);
    if (this.turns.length > 0) {
      await this.save();
      let summary: string | 'failed';
      try {
        const messages = [...toMessages(this.turns), { role: 'user' as const, content: summaryPrompt(this.d.lang) }];
        summary = (await chat(this.d.api, { messages }, () => {})).trim() || 'failed';
      } catch {
        summary = 'failed';
      }
      await this.save(summary);
    }
    this.setState('ended');
  }

  private onSpeechStart(): void {
    const r = this.run;
    if (this._state !== 'speaking' || !this.d.bargeIn || !r) return;
    this.run = null;
    r.ac.abort();
    this.d.mouth.stopAll();
    if (this.keepPartial(r)) void this.save();
    this.setState('listening');
  }

  private onSpeechEnd(samples: Float32Array): void {
    if (this._state !== 'listening') return;
    const r: Run = { ac: new AbortController(), me: null, speaker: null };
    this.run = r;
    void this.turn(r, samples);
  }

  private async turn(r: Run, samples: Float32Array): Promise<void> {
    const live = () => this.run === r;
    this.setState('transcribing');
    let text: string;
    try {
      const wav = new Blob([encodeWav(samples, SAMPLE_RATE) as BlobPart], { type: 'audio/wav' });
      text = (await this.d.api.transcribe(wav, r.ac.signal)).trim();
    } catch (e) {
      if (live()) this.fail(r, 'transcribeFailed', e);
      return;
    }
    if (!live()) return;
    if (text.length < MIN_CHARS) {
      this.run = null;
      this.toListening();
      return;
    }
    if (isEndCommand(text)) {
      await this.stop();
      return;
    }

    r.me = text;
    this.setState('thinking', { me: text });
    this.d.cues.thinking();
    const speaker = new Speaker((t, sig) => this.d.api.speak(t, sig), this.d.mouth, r.ac.signal, () => {
      if (live() && this._state !== 'speaking') this.setState('speaking');
    });
    r.speaker = speaker;
    const playing = speaker.run();
    playing.catch((e) => {
      if (live()) this.fail(r, 'speakFailed', e);
    });

    const splitter = new SentenceSplitter();
    const messages = [...toMessages(this.turns.slice(-CONTEXT_TURNS)), { role: 'user' as const, content: text }];
    let answer: string;
    try {
      answer = await chat(
        this.d.api,
        { messages, style: 'voice' },
        (d) => {
          if (live()) for (const c of splitter.push(d)) speaker.add(c);
        },
        r.ac.signal,
      );
    } catch (e) {
      if (live()) this.fail(r, 'chatFailed', e);
      return;
    }
    if (!live()) return;
    for (const c of splitter.flush()) speaker.add(c);
    speaker.end();
    answer = answer.trim();
    if (!answer) {
      this.fail(r, 'chatFailed', new Error('empty answer'));
      return;
    }
    try {
      await playing;
    } catch {
      return; // handled by the catch above
    }
    if (!live()) return;
    this.run = null;
    this.turns.push({ role: 'me', text }, { role: 'ai', text: answer });
    void this.save();
    this.toListening({ me: text, ai: answer });
  }

  /** A turn failed: stop its sound, keep anything already spoken, tell the user, listen again. */
  private fail(r: Run, key: StrKey, e: unknown): void {
    this.run = null;
    r.ac.abort();
    this.d.mouth.stopAll();
    if (r.speaker && r.speaker.spoken.length > 0 && this.keepPartial(r)) void this.save();
    this.d.notify(`${str(this.d.lang, key)}: ${errText(e)}`);
    this.toListening();
  }

  /** Records the question and the spoken part of the answer (cut). Returns whether anything was added. */
  private keepPartial(r: Run): boolean {
    if (r.me === null) return false;
    this.turns.push({ role: 'me', text: r.me });
    const spoken = r.speaker?.spoken ?? [];
    if (spoken.length > 0) this.turns.push({ role: 'ai', text: spoken.join(' '), cut: true });
    r.me = null;
    return true;
  }

  private async save(summary: string | 'failed' | null = null): Promise<void> {
    try {
      await this.d.writer.save([...this.turns], summary);
    } catch (e) {
      this.d.notify(`${str(this.d.lang, 'saveFailed')}: ${errText(e)}`);
    }
  }

  // A method, so TypeScript does not narrow the state across the awaits in start().
  private isStarting(): boolean {
    return this._state === 'starting';
  }

  private toListening(last?: { me?: string; ai?: string }): void {
    this.setState('listening', last);
    this.d.cues.listening();
  }

  private setState(s: State, last?: { me?: string; ai?: string }): void {
    this._state = s;
    this.d.onState(s, last);
  }
}
