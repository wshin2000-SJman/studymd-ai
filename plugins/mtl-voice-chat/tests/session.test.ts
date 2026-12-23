import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VoiceSession } from '../src/session.ts';
import type { Ears, Mouth, State } from '../src/session.ts';
import { NoteWriter } from '../src/noteWriter.ts';
import type { Lang } from '../src/i18n.ts';

type Msg = { role: 'user' | 'assistant'; content: string };
type ChatCall = { messages: Msg[]; style?: 'voice'; signal?: AbortSignal };
type Cb = { onDelta(s: string): void; onDone(): void; onError(e: string): void };

const tick = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

type Opts = {
  lang?: Lang;
  bargeIn?: boolean;
  /** Transcripts in order; an Error rejects. */
  heard?: (string | Error)[];
  /** Chat answer for each non-summary chat; default 'Answer one. Answer two.' */
  answer?: (call: ChatCall, cb: Cb) => void | Promise<void>;
  summary?: (cb: Cb) => void;
  /** When true, mouth.play waits until the test calls finish/stopAll. */
  manualMouth?: boolean;
  earsStart?: () => Promise<void>;
  summaryTimeoutMs?: number;
};

function setup(o: Opts = {}) {
  const log: string[] = [];
  const notes: string[] = [];
  const states: State[] = [];
  const chats: ChatCall[] = [];
  const speaks: string[] = [];
  let openSpeaks = 0;
  let maxOpenSpeaks = 0;
  const heard = [...(o.heard ?? [])];
  let mtime = 1;
  const contents: string[] = [];
  const created: string[] = [];
  let ignored = 0;

  const api = {
    async createNote(name: string, content: string) {
      created.push(name);
      contents.push(content);
      return { path: name, name, content, updated_at: '', mtime: ++mtime };
    },
    async saveNote(path: string, content: string) {
      contents.push(content);
      return { path, name: path, content, updated_at: '', mtime: ++mtime };
    },
    async streamChat(params: { messages: Msg[]; style?: 'voice' }, cb: Cb, signal?: AbortSignal) {
      const call = { ...params, signal };
      chats.push(call);
      if (!params.style) {
        if (o.summary) o.summary(cb);
        else {
          cb.onDelta('### Key ideas\n- x');
          cb.onDone();
        }
        return;
      }
      if (o.answer) await o.answer(call, cb);
      else {
        cb.onDelta('Answer one. ');
        cb.onDelta('Answer two.');
        cb.onDone();
      }
    },
    async transcribe(wav: Blob) {
      assert.equal(wav.type, 'audio/wav');
      const next = heard.shift();
      if (next === undefined) throw new Error('no more speech scripted');
      if (next instanceof Error) throw next;
      return next;
    },
    async speak(text: string, signal?: AbortSignal) {
      speaks.push(text);
      openSpeaks++;
      maxOpenSpeaks = Math.max(maxOpenSpeaks, openSpeaks);
      await tick(1);
      openSpeaks--;
      if (signal?.aborted) throw new Error('aborted');
      return Object.assign(new Blob([text]), { text });
    },
    async getVoiceSettings() {
      throw new Error('unused');
    },
    async setVoiceSettings() {
      throw new Error('unused');
    },
  };

  let handlers: { onSpeechStart(): void; onSpeechEnd(samples: Float32Array): void } | null = null;
  const ears: Ears = {
    async start(h) {
      handlers = h;
      if (o.earsStart) await o.earsStart();
    },
    stop() {
      log.push('ears.stop');
    },
  };

  const playing: { text: string; onStarted: () => void; done: () => void }[] = [];
  const played: string[] = [];
  const mouth: Mouth = {
    play(audio, onStarted) {
      const text = (audio as Blob & { text: string }).text;
      played.push(text);
      if (!o.manualMouth) {
        onStarted();
        return Promise.resolve();
      }
      const d = deferred<void>();
      playing.push({ text, onStarted, done: () => d.resolve() });
      return d.promise;
    },
    stopAll() {
      log.push('mouth.stopAll');
      for (const p of playing.splice(0)) p.done();
    },
  };

  const cues = {
    listening: () => log.push('cue.listening'),
    thinking: () => log.push('cue.thinking'),
  };
  const lang = o.lang ?? 'en';
  const notify = (m: string) => notes.push(m);
  const writer = new NoteWriter(api, 'VoiceLogs', new Date(2026, 11, 23, 14, 5), lang, notify);
  const session = new VoiceSession({
    api,
    ears,
    mouth,
    cues,
    writer,
    lang,
    bargeIn: o.bargeIn ?? true,
    notify,
    onState: (s) => states.push(s),
    onIgnored: () => {
      ignored++;
    },
    summaryTimeoutMs: o.summaryTimeoutMs,
  });

  const speech = {
    start: () => handlers!.onSpeechStart(),
    end: () => handlers!.onSpeechEnd(new Float32Array(1600)),
  };
  /** Says something: speech start + end, then lets the turn run. */
  const say = async () => {
    speech.start();
    speech.end();
    await tick(20);
  };
  return {
    session, api, log, notes, states, chats, speaks, played, playing, contents, created, speech, say,
    maxOpenSpeaks: () => maxOpenSpeaks,
    ignored: () => ignored,
    last: () => contents[contents.length - 1] ?? '',
  };
}

test('one_full_turn_saves_me_and_ai', async () => {
  const f = setup({ heard: ['What is a cat?'] });
  await f.session.start();
  assert.equal(f.session.state, 'listening');
  await f.say();
  assert.equal(f.session.state, 'listening');
  assert.equal(f.chats.length, 1);
  assert.equal(f.chats[0].style, 'voice');
  assert.deepEqual(f.chats[0].messages, [{ role: 'user', content: 'What is a cat?' }]);
  assert.deepEqual(f.played, ['Answer one.', 'Answer two.']);
  assert.ok(f.states.includes('transcribing'));
  assert.ok(f.states.includes('thinking'));
  assert.ok(f.states.includes('speaking'));
  assert.equal(f.created.length, 1);
  assert.equal(
    f.last(),
    '# 2026-12-23 14:05 Voice chat\n\n**Me**: What is a cat?\n\n**AI**: Answer one. Answer two.\n',
  );
});

test('empty_transcript_is_not_a_turn', async () => {
  const f = setup({ heard: ['  ', '...?!', 'Hello there'] });
  await f.session.start();
  await f.say();
  assert.equal(f.session.state, 'listening');
  await f.say();
  assert.equal(f.session.state, 'listening');
  assert.equal(f.chats.length, 0);
  assert.equal(f.contents.length, 0);
  await f.say();
  assert.equal(f.chats.length, 1);
  assert.ok(f.last().includes('**Me**: Hello there'));
});

test('end_command_stops_and_summarizes', async () => {
  const f = setup({ heard: ['Question one', 'end chat.'] });
  await f.session.start();
  await f.say();
  await f.say();
  assert.equal(f.session.state, 'ended');
  assert.ok(f.log.includes('ears.stop'));
  assert.equal(f.chats.length, 2);
  const sum = f.chats[1];
  assert.equal(sum.style, undefined);
  assert.equal(sum.messages.length, 3);
  assert.equal(sum.messages[2].role, 'user');
  assert.ok(sum.messages[2].content.startsWith('Summarize the conversation above.'));
  assert.ok(!f.last().includes('end chat'));
  assert.ok(f.last().endsWith('## Summary\n\n### Key ideas\n- x\n'));
});

test('barge_in_cuts_answer_to_spoken_sentences', async () => {
  const f = setup({
    heard: ['Tell me three things', 'Wait'],
    manualMouth: true,
    answer: (_c, cb) => {
      cb.onDelta('First thing here. Second thing here. Third thing here.');
      cb.onDone();
    },
  });
  await f.session.start();
  await f.say();
  assert.equal(f.playing.length, 1);
  f.playing[0].onStarted();
  assert.equal(f.session.state, 'speaking');
  f.speech.start();
  assert.equal(f.session.state, 'listening');
  assert.ok(f.log.includes('mouth.stopAll'));
  assert.ok(f.chats[0].signal?.aborted);
  await tick(20);
  assert.ok(f.last().endsWith('**AI**: First thing here. (cut off)\n'));
  assert.deepEqual(f.played, ['First thing here.']);
  // the new speech is handled normally
  f.speech.end();
  await tick(20);
  assert.equal(f.chats.length, 2);
  assert.deepEqual(
    f.chats[1].messages.map((m) => m.content),
    ['Tell me three things', 'First thing here.', 'Wait'],
  );
});

test('speech_start_while_thinking_does_not_barge_in', async () => {
  const f = setup({ heard: ['Hi there', 'Wait'], manualMouth: true });
  await f.session.start();
  await f.say();
  // the first clip is queued but has not started → still 'thinking'
  assert.equal(f.session.state, 'thinking');
  f.speech.start(); // not speaking yet → no barge-in
  assert.equal(f.session.state, 'thinking');
  assert.equal(f.log.includes('mouth.stopAll'), false);
});

test('barge_in_off_ignores_speech_while_speaking', async () => {
  const f = setup({ heard: ['Q one', 'Interrupt'], manualMouth: true, bargeIn: false });
  await f.session.start();
  await f.say();
  f.playing[0].onStarted();
  assert.equal(f.session.state, 'speaking');
  f.speech.start();
  f.speech.end();
  await tick(20);
  assert.equal(f.session.state, 'speaking');
  assert.equal(f.log.includes('mouth.stopAll'), false);
  assert.equal(f.chats.length, 1);
  f.playing[0].done();
  await tick(20);
  f.playing[1].onStarted();
  f.playing[1].done();
  await tick(20);
  assert.equal(f.session.state, 'listening');
  assert.ok(f.last().includes('**AI**: Answer one. Answer two.\n'));
  assert.ok(!f.last().includes('Interrupt'));
});

test('barge_in_off_ignores_speech_that_started_while_speaking_even_if_it_ends_later', async () => {
  const f = setup({ heard: ['Q one', 'Echo'], manualMouth: true, bargeIn: false });
  await f.session.start();
  await f.say();
  f.playing[0].onStarted();
  f.speech.start(); // the AI's own voice
  f.playing[0].done();
  await tick(20);
  f.playing[1].onStarted();
  f.playing[1].done();
  await tick(20);
  assert.equal(f.session.state, 'listening');
  f.speech.end();
  await tick(20);
  assert.equal(f.chats.length, 1);
  assert.equal(f.session.state, 'listening');
  // the next real speech still works (transcribe is reached: 'Echo' is next in the script)
  await f.say();
  assert.equal(f.chats.length, 2);
});

test('barge_in_after_every_sentence_started_keeps_the_whole_answer', async () => {
  const f = setup({ heard: ['Hi there'], manualMouth: true });
  await f.session.start();
  await f.say();
  f.playing[0].onStarted();
  f.playing[0].done();
  await tick(20);
  f.playing[1].onStarted();
  f.speech.start();
  await tick(20);
  assert.ok(f.last().endsWith('**AI**: Answer one. Answer two.\n'));
});

test('failed_turn_returns_to_listening_and_keeps_saved_turns', async () => {
  const f = setup({ heard: ['First question', new Error('server down')] });
  await f.session.start();
  await f.say();
  const saved = f.last();
  const savesBefore = f.contents.length;
  await f.say();
  assert.equal(f.session.state, 'listening');
  assert.equal(f.notes.length, 1);
  assert.ok(f.notes[0].endsWith(': server down'));
  assert.equal(f.contents.length, savesBefore);
  assert.equal(saved, f.last());
  assert.equal(f.chats.length, 1);
});

test('chat_failure_notifies_and_returns_to_listening', async () => {
  const f = setup({
    heard: ['Hi there'],
    answer: (_c, cb) => cb.onError('quota'),
  });
  await f.session.start();
  await f.say();
  assert.equal(f.session.state, 'listening');
  assert.deepEqual(f.notes, ["Couldn't get an answer from the AI: quota"]);
  assert.equal(f.last(), '# 2026-12-23 14:05 Voice chat\n\n**Me**: Hi there\n');
});

test('empty_answer_notifies_without_raw_text', async () => {
  const f = setup({ heard: ['Hi there'], answer: (_c, cb) => { cb.onDelta('  '); cb.onDone(); } });
  await f.session.start();
  await f.say();
  assert.deepEqual(f.notes, ["Couldn't get an answer from the AI"]);
  assert.ok(f.last().includes('**Me**: Hi there'));
});

test('unanswered_question_stays_in_note_but_not_in_next_context', async () => {
  let n = 0;
  const f = setup({
    heard: ['First question', 'Second question', 'Third question'],
    answer: (_c, cb) => {
      n++;
      if (n === 2) return cb.onError('quota');
      cb.onDelta(`Answer ${n}.`);
      cb.onDone();
    },
  });
  await f.session.start();
  await f.say();
  await f.say();
  await f.say();
  assert.deepEqual(
    f.chats[2].messages.map((m) => m.content),
    ['First question', 'Answer 1.', 'Third question'],
  );
  assert.ok(f.last().includes('**Me**: Second question\n\n**Me**: Third question'));
});

test('save_failure_notifies_and_keeps_going', async () => {
  const f = setup({ heard: ['Q1', 'Q2'] });
  let fail = true;
  const orig = f.api.createNote;
  f.api.createNote = async (n: string, c: string) => {
    if (fail) {
      fail = false;
      throw new Error('disk full');
    }
    return orig(n, c);
  };
  await f.session.start();
  await f.say();
  assert.equal(f.notes.length, 1);
  assert.ok(f.notes[0].endsWith(': disk full'));
  assert.equal(f.session.state, 'listening');
  await f.say();
  assert.ok(f.last().includes('**Me**: Q1'));
  assert.ok(f.last().includes('**Me**: Q2'));
});

test('stop_during_speaking_saves_cut_answer_then_summary', async () => {
  const f = setup({
    heard: ['Hi there'],
    manualMouth: true,
    answer: (_c, cb) => {
      cb.onDelta('First thing here. Second thing here.');
      cb.onDone();
    },
  });
  await f.session.start();
  await f.say();
  f.playing[0].onStarted();
  const p = f.session.stop();
  assert.equal(f.session.state, 'ending');
  assert.deepEqual(f.log.filter((l) => l !== 'cue.listening' && l !== 'cue.thinking'), [
    'ears.stop',
    'mouth.stopAll',
  ]);
  f.speech.start();
  f.speech.end(); // ignored while ending
  await p;
  assert.equal(f.session.state, 'ended');
  assert.equal(f.chats.length, 2);
  assert.equal(
    f.last(),
    '# 2026-12-23 14:05 Voice chat\n\n**Me**: Hi there\n\n**AI**: First thing here. (cut off)\n\n## Summary\n\n### Key ideas\n- x\n',
  );
  await f.session.stop(); // idempotent
  assert.equal(f.chats.length, 2);
});

test('stop_while_starting_ends_cleanly', async () => {
  const gate = deferred<void>();
  const f = setup({ earsStart: () => gate.promise });
  const started = f.session.start();
  assert.equal(f.session.state, 'starting');
  await f.session.stop();
  gate.resolve();
  await started;
  assert.equal(f.session.state, 'ended');
  assert.equal(f.created.length, 0);
});

test('start_failure_ends_without_note', async () => {
  const f = setup({ earsStart: async () => { throw new Error('no mic'); } });
  await f.session.start();
  assert.equal(f.session.state, 'ended');
  assert.equal(f.notes.length, 1);
  assert.equal(f.created.length, 0);
  assert.equal(f.contents.length, 0);
});

test('context_is_last_10_turns', async () => {
  const heard = Array.from({ length: 13 }, (_, i) => `Question ${i + 1}`);
  const f = setup({ heard });
  await f.session.start();
  for (let i = 0; i < 13; i++) await f.say();
  const m = f.chats[12].messages;
  assert.equal(m.length, 11);
  assert.deepEqual(m[0], { role: 'user', content: 'Question 8' });
  assert.deepEqual(m[10], { role: 'user', content: 'Question 13' });
  assert.equal(m[9].role, 'assistant');
});

test('speak_requests_stay_at_most_2_ahead', async () => {
  const f = setup({
    heard: ['Hi there'],
    manualMouth: true,
    answer: (_c, cb) => {
      cb.onDelta('Sentence number one. Sentence number two. Sentence number three. Sentence number four. Sentence five here.');
      cb.onDone();
    },
  });
  await f.session.start();
  await f.say();
  assert.equal(f.speaks.length, 3); // playing #1, #2 and #3 fetched
  f.playing[0].onStarted();
  f.playing[0].done();
  await tick(20);
  assert.equal(f.speaks.length, 4);
  assert.deepEqual(f.played, ['Sentence number one.', 'Sentence number two.']);
  assert.ok(f.maxOpenSpeaks() <= 3);
});

test('summary_failure_writes_failed', async () => {
  const f = setup({ heard: ['Hi there'], summary: (cb) => cb.onError('boom') });
  await f.session.start();
  await f.say();
  await f.session.stop();
  assert.equal(f.session.state, 'ended');
  assert.ok(f.last().endsWith("## Summary\n\nCouldn't make the summary.\n"));
});

test('summary_timeout_writes_failed_and_ends', async () => {
  let seen: AbortSignal | undefined;
  const f = setup({
    heard: ['Hi there'],
    summaryTimeoutMs: 5,
  });
  const orig = f.api.streamChat;
  f.api.streamChat = (p, cb, signal) => {
    if (p.style) return orig(p, cb, signal);
    seen = signal;
    return new Promise<void>(() => {}); // never answers, ignores the abort
  };
  await f.session.start();
  await f.say();
  await f.session.stop();
  assert.equal(f.session.state, 'ended');
  assert.ok(seen?.aborted);
  assert.ok(f.last().endsWith("## Summary\n\nCouldn't make the summary.\n"));
});

test('summary_aborted_host_calling_onDone_is_still_failed', async () => {
  // The real host reports a caller abort through onDone with the partial text.
  const f = setup({ heard: ['Hi there'], summaryTimeoutMs: 5 });
  f.api.streamChat = async (p, cb, signal) => {
    if (p.style) {
      cb.onDelta('Answer.');
      cb.onDone();
      return;
    }
    cb.onDelta('### Key ideas\n- partial');
    await new Promise<void>((r) => signal!.addEventListener('abort', () => r()));
    cb.onDone();
  };
  await f.session.start();
  await f.say();
  await f.session.stop();
  assert.ok(f.last().endsWith("## Summary\n\nCouldn't make the summary.\n"));
});

test('chat_returning_without_done_or_error_is_a_failure', async () => {
  const f = setup({ heard: ['Hi there'], answer: (_c, cb) => cb.onDelta('Half an answer. ') });
  await f.session.start();
  await f.say();
  assert.equal(f.session.state, 'listening');
  assert.deepEqual(f.notes, ["Couldn't get an answer from the AI"]);
});

test('stop_after_failed_start_emits_ended_once', async () => {
  const f = setup({ earsStart: async () => { throw new Error('no mic'); } });
  await f.session.start();
  await f.session.stop();
  assert.equal(f.states.filter((s) => s === 'ended').length, 1);
});

test('summary_empty_writes_failed', async () => {
  const f = setup({ heard: ['Hi there'], summary: (cb) => { cb.onDelta('  '); cb.onDone(); } });
  await f.session.start();
  await f.say();
  await f.session.stop();
  assert.ok(f.last().endsWith("## Summary\n\nCouldn't make the summary.\n"));
});

test('stop_without_turns_saves_nothing', async () => {
  const f = setup();
  await f.session.start();
  await f.session.stop();
  assert.equal(f.session.state, 'ended');
  assert.equal(f.chats.length, 0);
  assert.equal(f.created.length, 0);
});

test('speak_failure_notifies_and_returns_to_listening', async () => {
  const f = setup({ heard: ['Hi there'] });
  f.api.speak = async () => {
    throw new Error('tts down');
  };
  await f.session.start();
  await f.say();
  assert.equal(f.session.state, 'listening');
  assert.deepEqual(f.notes, ["Couldn't read the answer aloud: tts down"]);
  assert.equal(f.last(), '# 2026-12-23 14:05 Voice chat\n\n**Me**: Hi there\n');
  assert.ok(f.log.includes('mouth.stopAll'));
});

test('one_letter_answer_is_a_turn', async () => {
  const f = setup({ lang: 'ko', heard: [' 네. ', '응'] });
  await f.session.start();
  await f.say();
  await f.say();
  assert.equal(f.chats.length, 2);
  assert.equal(f.chats[0].messages[f.chats[0].messages.length - 1].content, '네.');
  assert.ok(f.last().includes('**나**: 응'));
});

test('markdown_is_not_read_aloud_but_the_note_keeps_it', async () => {
  const f = setup({
    heard: ['Hi there'],
    answer: (_c, cb) => {
      cb.onDelta('**Bold** word here.\n- A `code` item\nSee [docs](http://x) now.');
      cb.onDone();
    },
  });
  await f.session.start();
  await f.say();
  assert.deepEqual(f.speaks, ['Bold word here.', 'A code item', 'See docs now.']);
  assert.ok(f.last().includes('**AI**: **Bold** word here.\n- A `code` item\nSee [docs](http://x) now.'));
});

test('barge_in_cut_note_keeps_raw_markdown', async () => {
  const f = setup({
    heard: ['Tell me', 'Wait'],
    manualMouth: true,
    answer: (_c, cb) => {
      cb.onDelta('**First** thing here. Second thing here.');
      cb.onDone();
    },
  });
  await f.session.start();
  await f.say();
  f.playing[0].onStarted();
  f.speech.start();
  await tick(20);
  assert.deepEqual(f.played, ['First thing here.']);
  assert.ok(f.last().endsWith('**AI**: **First** thing here. (cut off)\n'));
});

test('speech_while_transcribing_or_thinking_is_reported_as_ignored', async () => {
  const gate = deferred<string>();
  const f = setup({ heard: ['Hi there'], manualMouth: true });
  const orig = f.api.transcribe;
  let first = true;
  f.api.transcribe = async (wav: Blob) => {
    if (first) {
      first = false;
      return gate.promise;
    }
    return orig(wav);
  };
  await f.session.start();
  await f.say();
  assert.equal(f.session.state, 'transcribing');
  await f.say(); // said while transcribing
  assert.equal(f.ignored(), 1);
  gate.resolve('Hi there');
  await tick(20);
  assert.equal(f.session.state, 'thinking');
  await f.say(); // said while thinking
  assert.equal(f.ignored(), 2);
  assert.equal(f.chats.length, 1);
  // speech while listening is not "ignored"
  f.playing[0].onStarted();
  f.playing[0].done();
  await tick(20);
  f.playing[1].onStarted();
  f.playing[1].done();
  await tick(20);
  assert.equal(f.session.state, 'listening');
  assert.equal(f.ignored(), 2);
});

test('barge_in_off_echo_is_not_reported_as_ignored', async () => {
  const f = setup({ heard: ['Q one'], manualMouth: true, bargeIn: false });
  await f.session.start();
  await f.say();
  f.playing[0].onStarted();
  f.speech.start();
  f.speech.end();
  await tick(20);
  assert.equal(f.ignored(), 0);
});

test('long_chat_summary_sends_one_transcript_message', async () => {
  const n = 50; // 50 turns = 100 messages, more than the server keeps
  const heard = Array.from({ length: n }, (_, i) => `Question ${i + 1}`);
  const f = setup({ heard });
  await f.session.start();
  for (let i = 0; i < n; i++) await f.say();
  await f.session.stop();
  const sum = f.chats[f.chats.length - 1];
  assert.equal(sum.style, undefined);
  assert.equal(sum.messages.length, 2);
  assert.equal(sum.messages[0].role, 'user');
  assert.ok(sum.messages[0].content.startsWith('Me: Question 1\n\nAI: Answer one. Answer two.'));
  assert.ok(sum.messages[0].content.includes('Me: Question 50'));
  assert.ok(sum.messages[1].content.startsWith('Summarize the conversation above.'));
});

test('short_chat_summary_keeps_chat_messages', async () => {
  const n = 49; // 98 messages: still sent as they are
  const heard = Array.from({ length: n }, (_, i) => `Question ${i + 1}`);
  const f = setup({ heard });
  await f.session.start();
  for (let i = 0; i < n; i++) await f.say();
  await f.session.stop();
  const sum = f.chats[f.chats.length - 1];
  assert.equal(sum.messages.length, 99);
  assert.deepEqual(sum.messages[0], { role: 'user', content: 'Question 1' });
});
