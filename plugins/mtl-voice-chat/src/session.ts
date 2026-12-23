import type { MtlHost } from './hostTypes.ts';
import { str } from './i18n.ts';
import type { Lang, StrKey } from './i18n.ts';
import type { NoteWriter } from './noteWriter.ts';
import { SentenceSplitter } from './sentences.ts';
import { Speaker } from './speaker.ts';
import type { Mouth } from './speaker.ts';
import { isEndCommand } from './endCommand.ts';
import { encodeWav } from './wav.ts';
import { SUMMARY_FAILED, SUMMARY_MAX_MESSAGES, summaryPrompt, transcriptMessage } from './transcript.ts';
import type { Summary, SummaryFailed, Turn } from './transcript.ts';
import { stripForSpeech } from './speechText.ts';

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
  /** Speech that ended while the answer was being prepared (transcribing or thinking) was not heard. */
  onIgnored?(): void;
  /** How long the closing summary may take. Default 90 s. */
  summaryTimeoutMs?: number;
}

type Msg = { role: 'user' | 'assistant'; content: string };

/** One question and answer in progress. `answer` is set once the whole answer has streamed in. */
type Run = { ac: AbortController; me: string | null; speaker: Speaker | null; answer: string | null };

const CONTEXT_TURNS = 10;
const SAMPLE_RATE = 16000;
/** Shortest answer that counts as speech, in letters (spaces and punctuation not counted): "네" is a turn. */
const MIN_CHARS = 1;
const SUMMARY_TIMEOUT_MS = 90_000;

const errText = (e: unknown) => (e instanceof Error ? e.message : e == null ? '' : String(e));

/** Chat context: answered questions only (a `me` with no `ai` after it stays in the note, not in the context). */
function contextMessages(turns: Turn[]): Msg[] {
  const out: Msg[] = [];
  turns.forEach((t, i) => {
    if (t.role === 'ai') out.push({ role: 'assistant', content: t.text });
    else if (turns[i + 1]?.role === 'ai') out.push({ role: 'user', content: t.text });
  });
  return out;
}

/** Summary input: every turn; back-to-back questions are joined so roles still alternate. */
function allMessages(turns: Turn[]): Msg[] {
  const out: Msg[] = [];
  for (const t of turns) {
    const role = t.role === 'me' ? 'user' : 'assistant';
    const prev = out[out.length - 1];
    if (prev && prev.role === role) prev.content += `\n\n${t.text}`;
    else out.push({ role, content: t.text });
  }
  return out;
}

/** Letters and numbers in a transcript (spaces, punctuation and symbols not counted). */
export function meaningfulLength(text: string): number {
  return Array.from(text.replace(/[\s\p{P}\p{S}]/gu, '')).length;
}

/**
 * Summary input. Up to SUMMARY_MAX_MESSAGES: the turns as chat messages. Longer (the server keeps
 * only the last 100 messages): the whole conversation as one message, so the summary covers all of it.
 */
export function summaryMessages(turns: Turn[], lang: Lang): Msg[] {
  const msgs = allMessages(turns);
  const prompt = { role: 'user' as const, content: summaryPrompt(lang) };
  if (msgs.length <= SUMMARY_MAX_MESSAGES) return [...msgs, prompt];
  return [{ role: 'user', content: transcriptMessage(turns, lang) }, prompt];
}

/**
 * Streams one chat answer; resolves with the full text, rejects on error.
 * An abort always rejects: the host's streamChat reports a caller abort through onDone.
 */
function chat(
  api: MtlHost['api'],
  params: { messages: Msg[]; style?: 'voice' },
  onDelta: (d: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const aborted = () => new Error('aborted');
    if (signal?.aborted) return reject(aborted());
    signal?.addEventListener('abort', () => reject(aborted()), { once: true });
    api
      .streamChat(
        params,
        {
          onDelta: (d) => {
            text += d;
            onDelta(d);
          },
          onDone: () => (signal?.aborted ? reject(aborted()) : resolve(text)),
          onError: (e) => reject(new Error(e)),
        },
        signal,
      )
      // Returned without onDone/onError: the stream did not finish properly.
      .then(() => reject(new Error('')), reject);
  });
}

/** Hands-free voice chat: listen → transcribe → answer aloud, turn after turn, then a summary. */
export class VoiceSession {
  private d: SessionDeps;
  private _state: State = 'idle';
  private turns: Turn[] = [];
  private run: Run | null = null;
  private stopping: Promise<void> | null = null;
  /** Whether the current speech segment's start was accepted (heard while listening, or a real barge-in). */
  private heardStart = false;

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
    if (this._state === 'ended') return;
    if (this._state === 'idle') {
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
      await this.save(await this.summarize());
    }
    this.setState('ended');
  }

  private async summarize(): Promise<string | SummaryFailed> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.d.summaryTimeoutMs ?? SUMMARY_TIMEOUT_MS);
    try {
      const messages = summaryMessages(this.turns, this.d.lang);
      return (await chat(this.d.api, { messages }, () => {}, ac.signal)).trim() || SUMMARY_FAILED;
    } catch {
      return SUMMARY_FAILED;
    } finally {
      clearTimeout(timer);
    }
  }

  private onSpeechStart(): void {
    const r = this.run;
    this.heardStart = this._state === 'listening';
    if (this._state !== 'speaking' || !this.d.bargeIn || !r) return;
    this.heardStart = true;
    this.run = null;
    r.ac.abort();
    this.d.mouth.stopAll();
    if (this.keepPartial(r)) void this.save();
    this.setState('listening');
  }

  private onSpeechEnd(samples: Float32Array): void {
    const accepted = this.heardStart;
    this.heardStart = false;
    // Said while the answer is being prepared: not heard, and the user is told so.
    if (this._state === 'transcribing' || this._state === 'thinking') {
      this.d.onIgnored?.();
      return;
    }
    // A segment that began while the AI was talking (barge-in off) is its own voice or noise: drop it.
    if (this._state !== 'listening' || !accepted) return;
    const r: Run = { ac: new AbortController(), me: null, speaker: null, answer: null };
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
    if (meaningfulLength(text) < MIN_CHARS) {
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
    // Markdown marks are not read aloud; the note keeps the raw answer.
    const say = (c: string) => {
      const spoken = stripForSpeech(c);
      if (spoken) speaker.add(spoken, c);
    };
    const messages = [...contextMessages(this.turns).slice(-CONTEXT_TURNS), { role: 'user' as const, content: text }];
    let answer: string;
    try {
      answer = await chat(
        this.d.api,
        { messages, style: 'voice' },
        (d) => {
          if (live()) for (const c of splitter.push(d)) say(c);
        },
        r.ac.signal,
      );
    } catch (e) {
      if (live()) this.fail(r, 'chatFailed', e);
      return;
    }
    if (!live()) return;
    for (const c of splitter.flush()) say(c);
    speaker.end();
    answer = answer.trim();
    if (!answer) {
      this.fail(r, 'chatFailed', null);
      return;
    }
    r.answer = answer;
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

  /** A turn failed: stop its sound, keep the question and anything already spoken, tell the user, listen again. */
  private fail(r: Run, key: StrKey, e: unknown): void {
    this.run = null;
    r.ac.abort();
    this.d.mouth.stopAll();
    if (this.keepPartial(r)) void this.save();
    const detail = errText(e);
    this.d.notify(detail ? `${str(this.d.lang, key)}: ${detail}` : str(this.d.lang, key));
    this.toListening();
  }

  /**
   * Records the question and the spoken part of the answer (cut), or the whole answer when every
   * sentence of a finished answer has started. Returns whether anything was added.
   */
  private keepPartial(r: Run): boolean {
    if (r.me === null) return false;
    this.turns.push({ role: 'me', text: r.me });
    if (r.answer !== null && r.speaker?.allStarted()) {
      this.turns.push({ role: 'ai', text: r.answer });
    } else {
      const spoken = r.speaker?.spoken ?? [];
      if (spoken.length > 0) this.turns.push({ role: 'ai', text: spoken.join(' '), cut: true });
    }
    r.me = null;
    return true;
  }

  private async save(summary: Summary = null): Promise<void> {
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
