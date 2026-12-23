import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Presence } from '../src/utils/presence.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

/** A stream the test controls: `close()` ends it like a server that stopped. */
function openStream() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c;
      c.enqueue(new TextEncoder().encode('event: hello\ndata: ok\n\n'));
    },
  });
  return {
    response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    ping: () => ctl.enqueue(new TextEncoder().encode(':\n\n')),
    close: () => ctl.close(),
    fail: () => ctl.error(new Error('connection reset')),
  };
}

test('stays connected, and reconnects when the stream ends or breaks', async () => {
  const streams: ReturnType<typeof openStream>[] = [];
  const gone: boolean[] = [];
  const p = new Presence({
    open: async () => {
      const s = openStream();
      streams.push(s);
      return s.response;
    },
    onGone: (g) => gone.push(g),
    retryMs: [0, 10],
    silentMs: 10_000,
  });
  p.start();
  await until(() => p.opened === 1, 'first connection');
  streams[0].close();
  await until(() => p.opened === 2, 'reconnect after the end');
  streams[1].fail();
  await until(() => p.opened === 3, 'reconnect after a break');
  assert.ok(!gone.includes(true));
  p.stop();
});

test('two failed connections in a row report the server gone; an answer clears it', async () => {
  let up = false;
  const gone: boolean[] = [];
  const p = new Presence({
    open: async () => {
      if (!up) throw new TypeError('Failed to fetch');
      return openStream().response;
    },
    onGone: (g) => gone.push(g),
    retryMs: [0, 10],
  });
  p.start();
  await until(() => gone.includes(true), 'gone');
  up = true;
  await until(() => p.opened === 1, 'back');
  assert.equal(gone[gone.length - 1], false);
  p.stop();
});

test('wake tries at once instead of waiting', async () => {
  let calls = 0;
  const p = new Presence({
    open: async () => {
      calls += 1;
      throw new TypeError('Failed to fetch');
    },
    onGone: () => {},
    retryMs: [0, 60_000],
  });
  p.start();
  await until(() => calls === 1, 'first try');
  await sleep(30);
  assert.equal(calls, 1, 'waiting a minute');
  p.wake();
  await until(() => calls === 2, 'tried after wake');
  await sleep(30);
  assert.equal(calls, 2, 'one try, then waiting again');
  p.stop();
});

test('a connection that goes silent is opened again', async () => {
  const streams: ReturnType<typeof openStream>[] = [];
  const p = new Presence({
    open: async (signal) => {
      const s = openStream();
      streams.push(s);
      signal.addEventListener('abort', () => s.fail());
      return s.response;
    },
    onGone: () => {},
    retryMs: [0, 5],
    silentMs: 60,
  });
  p.start();
  await until(() => p.opened === 1, 'open');
  for (let i = 0; i < 4; i += 1) {
    await sleep(25);
    streams[0].ping(); // pings keep it open
  }
  assert.equal(p.opened, 1);
  await until(() => p.opened === 2, 'reopened after silence');
  p.stop();
});

test('a refusal (any HTTP answer) is not "gone", and stop ends everything', async () => {
  const gone: boolean[] = [];
  let calls = 0;
  const p = new Presence({
    open: async () => {
      calls += 1;
      return new Response('{}', { status: 429 });
    },
    onGone: (g) => gone.push(g),
    retryMs: [0, 5],
  });
  p.start();
  await until(() => calls >= 3, 'retries');
  assert.ok(!gone.includes(true));
  p.stop();
  const after = calls;
  await sleep(40);
  assert.equal(calls, after);
});

test('with a lock, only the holder connects', async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let calls = 0;
  const lock = async (signal: AbortSignal, body: () => Promise<void>) => {
    await held; // another window holds it
    if (!signal.aborted) await body();
  };
  const p = new Presence({
    open: async () => {
      calls += 1;
      return openStream().response;
    },
    onGone: () => {},
    lock,
  });
  p.start();
  await sleep(30);
  assert.equal(calls, 0);
  release();
  await until(() => calls === 1, 'connected after the lock');
  p.stop();
});

/** A Web Locks stand-in: one holder at a time, waiters in order. */
function fakeLock() {
  let tail: Promise<void> = Promise.resolve();
  let holder = '';
  const lockFor =
    (name: string) =>
    (signal: AbortSignal, body: () => Promise<void>): Promise<void> => {
      const turn = tail.then(async () => {
        if (signal.aborted) return;
        holder = name;
        try {
          await body();
        } finally {
          holder = '';
        }
      });
      tail = turn.catch(() => undefined);
      return turn;
    };
  return { lockFor, holder: () => holder };
}

test('a window whose token stopped working gives the lock to one that can connect', async () => {
  const locks = fakeLock();
  let staleCalls = 0;
  const stale = new Presence({
    open: async () => {
      staleCalls += 1;
      return new Response('{}', { status: 401 });
    },
    onGone: () => {},
    lock: locks.lockFor('stale'),
    retryMs: [0, 30],
  });
  const fresh = new Presence({
    open: async () => openStream().response,
    onGone: () => {},
    lock: locks.lockFor('fresh'),
    retryMs: [0, 30],
  });
  stale.start();
  await until(() => staleCalls >= 1, 'stale tried');
  fresh.start();
  await until(() => fresh.opened === 1, 'the fresh window connected');
  assert.equal(locks.holder(), 'fresh');
  const before = staleCalls;
  await sleep(100);
  assert.equal(staleCalls, before, 'the stale window waits for the lock');
  stale.stop();
  fresh.stop();
});

for (const status of [403, 429]) {
  test(`a ${status} answer also gives the lock up`, async () => {
    const locks = fakeLock();
    const a = new Presence({
      open: async () => new Response('{}', { status }),
      onGone: () => {},
      lock: locks.lockFor('a'),
      retryMs: [0, 30],
    });
    const b = new Presence({ open: async () => openStream().response, onGone: () => {}, lock: locks.lockFor('b') });
    a.start();
    await sleep(10);
    b.start();
    await until(() => b.opened === 1, 'b connected');
    a.stop();
    b.stop();
  });
}
