import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../src/i18n/index.ts';
import { parseSseFrames, streamChat, getSettings, getNote, fetchLiveModels, getErrorStatus, AUDIO_TIMEOUT_MS, saveNote, snapshotNote, getNoteMeta, createNote, listNotesInfo, getErrorBody, recreateNotesFolder, listHistory, getHistoryVersion, restoreHistoryVersion, listTrash, restoreTrashItem, deleteTrashItem, emptyTrash, renameNote, deleteNote, deleteFolder, setHistoryWarningHandler, resetHistoryWarningForTest } from '../src/api/client.ts';

const TIMEOUT_MSG = '서버가 응답하지 않습니다. 잠시 뒤 다시 시도해 주세요.';
const HTTP_413_MSG = '파일이나 노트가 너무 큽니다.';
const HTTP_5XX_MSG = '서버 오류가 발생했습니다.';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  mock.timers.reset();
});

/** Replace fetch: the session token call answers a token, everything else goes to `handler`. */
function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response>): void {
  globalThis.fetch = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === '/api/session') {
      return Promise.resolve(Response.json({ token: 'tok' }));
    }
    return handler(url, init);
  }) as typeof fetch;
}

function streamOf(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(typeof c === 'string' ? enc.encode(c) : c);
      ctrl.close();
    },
  });
}

type Outcome = { deltas: string[]; statuses: string[]; done: number; errors: string[] };

async function runStream(
  body: ReadableStream<Uint8Array> | null,
  init: ResponseInit = { status: 200 },
  signal?: AbortSignal
): Promise<Outcome> {
  mockFetch(() => Promise.resolve(new Response(body, init)));
  const out: Outcome = { deltas: [], statuses: [], done: 0, errors: [] };
  await streamChat(
    { messages: [{ role: 'user', content: 'hi' }] },
    {
      onDelta: (c) => out.deltas.push(c),
      onStatus: (m) => out.statuses.push(m),
      onDone: () => {
        out.done += 1;
      },
      onError: (e) => out.errors.push(e),
    },
    signal
  );
  return out;
}

const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

// ---- pure parser ----

test('parseSseFrames returns complete events and keeps the unfinished rest', () => {
  const { events, rest } = parseSseFrames(frame({ type: 'delta', content: 'a' }) + 'data: {"type":"del');
  assert.deepEqual(events, [{ type: 'delta', content: 'a' }]);
  assert.equal(rest, 'data: {"type":"del');
});

test('parseSseFrames handles CRLF framing', () => {
  const { events, rest } = parseSseFrames('data: {"type":"delta","content":"x"}\r\n\r\ndata: {"type":"done"}\r\n\r\n');
  assert.deepEqual(events, [{ type: 'delta', content: 'x' }, { type: 'done' }]);
  assert.equal(rest, '');
});

test('parseSseFrames keeps a trailing CR so a CRLF split across chunks is not a frame break', () => {
  const first = parseSseFrames('data: {"type":"delta","content":"x"}\r');
  assert.deepEqual(first.events, []);
  const second = parseSseFrames(first.rest + '\ndata: more');
  assert.deepEqual(second.events, []);
});

test('parseSseFrames skips comments and malformed JSON', () => {
  const { events } = parseSseFrames(': keepalive\n\ndata: {oops\n\n' + frame({ type: 'done' }));
  assert.deepEqual(events, [{ type: 'done' }]);
});

// ---- stream path ----

test('stream: frame split mid-JSON and mid Korean character', async () => {
  const bytes = new TextEncoder().encode(frame({ type: 'delta', content: '한글' }) + frame({ type: 'done' }));
  // '한' is 3 bytes starting right after `"content":"`; cut inside it.
  const cut = new TextEncoder().encode('data: {"type":"delta","content":"').length + 1;
  const out = await runStream(streamOf([bytes.slice(0, 10), bytes.slice(10, cut), bytes.slice(cut)]));
  assert.deepEqual(out.deltas, ['한글']);
  assert.equal(out.done, 1);
  assert.deepEqual(out.errors, []);
});

test('stream: CRLF frames, keepalive comment, status and unknown events', async () => {
  const out = await runStream(
    streamOf([
      ': keepalive\r\n\r\n',
      'data: {"type":"status","message":"재시도 중"}\r\n\r\n',
      'data: {"type":"mystery","content":"x"}\r\n\r\n',
      'data: {"type":"delta","content":"ok"}\r\n\r\n',
      'data: {"type":"done"}\r\n\r\n',
    ])
  );
  assert.deepEqual(out.statuses, ['재시도 중']);
  assert.deepEqual(out.deltas, ['ok']);
  assert.equal(out.done, 1);
  assert.deepEqual(out.errors, []);
});

test('stream: error event before done reports only the error', async () => {
  const out = await runStream(
    streamOf([frame({ type: 'error', message: '키가 틀렸습니다' }), frame({ type: 'done' })])
  );
  assert.deepEqual(out.errors, ['키가 틀렸습니다']);
  assert.equal(out.done, 0);
});

test('stream: non-string error message falls back to a generic text', async () => {
  const out = await runStream(streamOf([frame({ type: 'error', message: { a: 1 } })]));
  assert.equal(out.errors.length, 1);
  assert.equal(typeof out.errors[0], 'string');
  assert.notEqual(out.errors[0], '[object Object]');
});

test('stream: EOF without done is an error', async () => {
  const out = await runStream(streamOf([frame({ type: 'delta', content: 'part' })]));
  assert.deepEqual(out.deltas, ['part']);
  assert.equal(out.done, 0);
  assert.equal(out.errors.length, 1);
});

test('stream: EOF with an unterminated done frame still completes', async () => {
  const out = await runStream(streamOf([frame({ type: 'delta', content: 'all' }), 'data: {"type":"done"}']));
  assert.deepEqual(out.deltas, ['all']);
  assert.equal(out.done, 1);
  assert.deepEqual(out.errors, []);
});

test('stream: buffer over 2 MB without a frame break is an error', async () => {
  const big = 'data: "' + 'x'.repeat(2 * 1024 * 1024 + 10);
  const out = await runStream(streamOf([big]));
  assert.equal(out.done, 0);
  assert.equal(out.errors.length, 1);
});

test('stream: a throwing onDelta is reported, not swallowed', async () => {
  mockFetch(() => Promise.resolve(new Response(streamOf([frame({ type: 'delta', content: 'a' }), frame({ type: 'done' })]))));
  const errors: string[] = [];
  let done = 0;
  await streamChat(
    { messages: [] },
    {
      onDelta: () => {
        throw new Error('render bug');
      },
      onDone: () => {
        done += 1;
      },
      onError: (e) => errors.push(e),
    }
  );
  assert.equal(done, 0);
  assert.deepEqual(errors, ['render bug']);
});

test('stream: the reader is cancelled after done', async () => {
  let cancelled = false;
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(enc.encode(frame({ type: 'done' })));
    },
    cancel() {
      cancelled = true;
    },
  });
  const out = await runStream(body);
  assert.equal(out.done, 1);
  assert.equal(cancelled, true);
});

test('stream: a user abort ends with onDone and no error', async () => {
  const controller = new AbortController();
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(enc.encode(frame({ type: 'delta', content: 'a' })));
    },
  });
  setTimeout(() => controller.abort(), 20);
  const out = await runStream(body, { status: 200 }, controller.signal);
  assert.equal(out.done, 1);
  assert.deepEqual(out.errors, []);
});

test('stream: 90 s without bytes is a timeout error', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const body = new ReadableStream<Uint8Array>({ start() {} });
  const pending = runStream(body);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  mock.timers.tick(89_000);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  mock.timers.tick(1_500);
  const out = await pending;
  assert.equal(out.done, 0);
  assert.deepEqual(out.errors, [TIMEOUT_MSG]);
});

test('stream: non-JSON 413 body shows the size message', async () => {
  const out = await runStream(null, { status: 413 });
  assert.deepEqual(out.errors, [HTTP_413_MSG]);
});

test('stream: JSON detail is still shown', async () => {
  mockFetch(() => Promise.resolve(Response.json({ detail: '설정 파일을 지금 읽을 수 없어' }, { status: 503 })));
  const errors: string[] = [];
  await streamChat({ messages: [] }, { onDelta() {}, onDone() {}, onError: (e) => errors.push(e) });
  assert.deepEqual(errors, ['설정 파일을 지금 읽을 수 없어']);
});

// ---- non-stream ----

test('non-stream: 5xx with a text body shows the server error message', async () => {
  mockFetch(() => Promise.resolve(new Response('boom', { status: 502 })));
  await assert.rejects(getSettings(), (err: Error) => {
    assert.equal(err.message, HTTP_5XX_MSG);
    assert.equal(getErrorStatus(err), 502);
    return true;
  });
});

test('non-stream: 5xx fallback follows the UI language', async () => {
  setLang('en');
  try {
    mockFetch(() => Promise.resolve(new Response('boom', { status: 500 })));
    await assert.rejects(getSettings(), { message: 'A server error occurred.' });
  } finally {
    setLang('ko');
  }
});

test('non-stream: other non-JSON status shows HTTP code', async () => {
  mockFetch(() => Promise.resolve(new Response('nope', { status: 405 })));
  await assert.rejects(getSettings(), { message: 'HTTP 405' });
});

test('non-stream: 30 s without an answer is a timeout', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  mockFetch(() => new Promise<Response>(() => {}));
  const pending = getSettings();
  let settled = false;
  pending.catch(() => {}).finally(() => {
    settled = true;
  });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  mock.timers.tick(29_000);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  mock.timers.tick(1_500);
  await assert.rejects(pending, { message: TIMEOUT_MSG });
});

// ---- edge cases (review round) ----

test('stream: user abort racing the idle timer gives exactly one terminal callback', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const body = new ReadableStream<Uint8Array>({ start() {} });
  const pending = runStream(body, { status: 200 }, controller.signal);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  mock.timers.tick(90_000);
  controller.abort();
  const out = await pending;
  assert.equal(out.done + out.errors.length, 1);
});

test('stream: a throwing onDone is rethrown and onError is not called', async () => {
  mockFetch(() => Promise.resolve(new Response(streamOf([frame({ type: 'done' })]))));
  const errors: string[] = [];
  await assert.rejects(
    streamChat(
      { messages: [] },
      {
        onDelta() {},
        onDone: () => {
          throw new Error('done bug');
        },
        onError: (e) => errors.push(e),
      }
    ),
    { message: 'done bug' }
  );
  assert.deepEqual(errors, []);
});

test('stream: error event followed by more bytes gives one onError and cancels the reader', async () => {
  let cancelled = false;
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(enc.encode(frame({ type: 'error', message: '실패' }) + frame({ type: 'delta', content: 'late' })));
      ctrl.enqueue(enc.encode(frame({ type: 'error', message: '또 실패' })));
    },
    cancel() {
      cancelled = true;
    },
  });
  const out = await runStream(body);
  assert.deepEqual(out.errors, ['실패']);
  assert.deepEqual(out.deltas, []);
  assert.equal(out.done, 0);
  assert.equal(cancelled, true);
});

test('stream: abort while reading a non-ok body ends with onDone, not an HTTP error', async () => {
  const controller = new AbortController();
  mockFetch(async () => {
    controller.abort();
    return new Response('boom', { status: 500 });
  });
  const errors: string[] = [];
  let done = 0;
  await streamChat(
    { messages: [] },
    {
      onDelta() {},
      onDone: () => {
        done += 1;
      },
      onError: (e) => errors.push(e),
    },
    controller.signal
  );
  assert.equal(done, 1);
  assert.deepEqual(errors, []);
});

test('non-stream: a user abort during the wait is an AbortError, not a timeout', async () => {
  mockFetch(() => new Promise<Response>(() => {}));
  const controller = new AbortController();
  const pending = getNote('a.md', controller.signal);
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, (err: Error) => {
    assert.equal(err.name, 'AbortError');
    assert.notEqual(err.message, TIMEOUT_MSG);
    return true;
  });
});

test('non-stream: live model list waits longer than 30 s (45 s budget)', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  mockFetch(() => new Promise<Response>(() => {}));
  const pending = fetchLiveModels({ provider: 'gemini' });
  let settled = false;
  pending.catch(() => {}).finally(() => {
    settled = true;
  });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  mock.timers.tick(31_000);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  mock.timers.tick(15_000);
  await assert.rejects(pending, { message: TIMEOUT_MSG });
});

test('audio client timeout outlasts the server upstream timeout (60 s)', () => {
  assert.equal(AUDIO_TIMEOUT_MS, 70_000);
});

test('saveNote sends the base hash and the notes folder id', async () => {
  let sent: { url: string; body: unknown } | null = null;
  mockFetch(async (url, init) => {
    sent = { url, body: JSON.parse(String(init.body)) };
    return Response.json({ path: 'a b.md', name: 'a b', content: 'x', updated_at: '', mtime: 2, hash: 'h2' });
  });
  const saved = await saveNote('sub/a b.md', 'x', { baseMtime: 1, baseHash: 'h1', rootId: 'r1' });
  assert.equal(saved.hash, 'h2');
  assert.deepEqual(sent, {
    url: '/api/note?path=sub%2Fa%20b.md',
    body: { content: 'x', base_mtime: 1, base_hash: 'h1', root_id: 'r1' },
  });
});

test('snapshotNote posts the text to keep; getNoteMeta asks for meta only', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  mockFetch(async (url, init) => {
    calls.push({ url, method: init.method, body: init.body as string | undefined });
    return url.includes('meta=1')
      ? Response.json({ path: 'a.md', mtime: 1, hash: 'h', root_id: 'r', read_only: false })
      : Response.json({ saved: true });
  });
  await snapshotNote('a.md', 'unsaved', 'r');
  const meta = await getNoteMeta('a.md');
  assert.equal(meta.hash, 'h');
  assert.equal(calls[0].url, '/api/history/snapshot');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].body!), { path: 'a.md', content: 'unsaved', root_id: 'r' });
  assert.equal(calls[1].url, '/api/note?path=a.md&meta=1');
});

test('a failed snapshot is an error (the app then keeps the text instead of reloading)', async () => {
  mockFetch(async () => Response.json({ detail: 'disk full' }, { status: 500 }));
  await assert.rejects(snapshotNote('a.md', 'x'), (err: Error) => err.message === 'disk full' && getErrorStatus(err) === 500);
});

test('a 503 keeps the JSON body, so the notes-folder banner can be shown', async () => {
  mockFetch(async () =>
    Response.json({ detail: 'gone', notes_folder: { status: 'missing', path: '/n' } }, { status: 503 })
  );
  await assert.rejects(listNotesInfo(), (err: Error) => {
    assert.equal(getErrorStatus(err), 503);
    assert.deepEqual((getErrorBody(err) as { notes_folder: unknown }).notes_folder, { status: 'missing', path: '/n' });
    return err.message === 'gone';
  });
  assert.equal(getErrorBody(new Error('x')), undefined);
});

test('createNote sends the notes folder id when given', async () => {
  const bodies: unknown[] = [];
  mockFetch(async (_url, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ path: 'a.md', name: 'a', content: '', updated_at: '' });
  });
  await createNote('a', 'x', 'r1');
  await createNote('b');
  assert.deepEqual(bodies, [{ name: 'a', content: 'x', root_id: 'r1' }, { name: 'b', content: '' }]);
});

test('recreateNotesFolder posts and returns the new folder status', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  mockFetch(async (url, init) => {
    calls.push({ url, method: init.method });
    return Response.json({ notes_folder: { status: 'ok', path: '/n' } });
  });
  assert.deepEqual(await recreateNotesFolder(), { status: 'ok', path: '/n' });
  assert.deepEqual(calls, [{ url: '/api/notes-folder/recreate', method: 'POST' }]);
});

test('saveNote sends a reason for plugin and AI writes (the server then always keeps a copy)', async () => {
  let body: unknown = null;
  mockFetch(async (_url, init) => {
    body = JSON.parse(String(init.body));
    return Response.json({ path: 'a.md', name: 'a', content: 'x', updated_at: '', mtime: 2, hash: 'h2' });
  });
  await saveNote('a.md', 'x', { baseHash: 'h1', reason: 'plugin' });
  assert.deepEqual(body, { content: 'x', base_hash: 'h1', reason: 'plugin' });
});

test('earlier versions: list, read and restore', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  mockFetch(async (url, init) => {
    calls.push({ url, method: init.method, body: init.body as string | undefined });
    if (url.startsWith('/api/history?')) return Response.json({ path: 'a b.md', versions: [{ id: '20261224-101500.md', time: 't', size: 3 }] });
    if (url.startsWith('/api/history/version')) return Response.json({ id: '20261224-101500.md', content: 'old', size: 3 });
    return Response.json({ path: 'a b.md', name: 'a b', content: 'old', updated_at: '', mtime: 3, hash: 'h3' });
  });
  const versions = await listHistory('sub/a b.md');
  assert.equal(versions[0].size, 3);
  assert.equal((await getHistoryVersion('sub/a b.md', '20261224-101500.md')).content, 'old');
  const restored = await restoreHistoryVersion('sub/a b.md', '20261224-101500.md', { baseHash: 'h2', rootId: 'r' });
  assert.equal(restored.hash, 'h3');
  assert.equal(calls[0].url, '/api/history?path=sub%2Fa%20b.md');
  assert.equal(calls[1].url, '/api/history/version?path=sub%2Fa%20b.md&id=20261224-101500.md');
  assert.equal(calls[2].url, '/api/history/restore');
  assert.equal(calls[2].method, 'POST');
  assert.deepEqual(JSON.parse(calls[2].body!), { path: 'sub/a b.md', id: '20261224-101500.md', base_hash: 'h2', root_id: 'r' });
});

test('trash: list, restore, delete one and empty', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  mockFetch(async (url, init) => {
    calls.push({ url, method: init.method, body: init.body as string | undefined });
    if (url === '/api/trash') return Response.json({ items: [{ id: 'x', original_path: 'n.md', known_path: true, deleted_at: 't', kind: 'note', size: 1 }] });
    if (url === '/api/trash/restore') return Response.json({ restored: true, path: 'n.md', kind: 'note', renamed: false });
    return Response.json({ deleted: true, removed: 1 });
  });
  assert.equal((await listTrash())[0].original_path, 'n.md');
  assert.equal((await restoreTrashItem('x')).path, 'n.md');
  await deleteTrashItem('x');
  await emptyTrash(['x']);
  assert.deepEqual(
    calls.map((c) => [c.url, c.method ?? 'GET', c.body ?? '']),
    [
      ['/api/trash', 'GET', ''],
      ['/api/trash/restore', 'POST', '{"id":"x"}'],
      ['/api/trash/delete', 'POST', '{"id":"x"}'],
      ['/api/trash/empty', 'POST', '{"ids":["x"]}'],
    ]
  );
});

test('a history_warning in a save, rename or delete answer is reported once per session', async () => {
  resetHistoryWarningForTest();
  const seen: string[] = [];
  setHistoryWarningHandler(() => seen.push('warned'));
  mockFetch(async (url, init) => {
    if (init.method === 'DELETE') return Response.json({ deleted: true, history_warning: true });
    return Response.json({ path: 'a.md', name: 'a', content: 'x', updated_at: '', mtime: 2, hash: 'h', history_warning: true });
  });
  await saveNote('a.md', 'x');
  await renameNote('a.md', 'b');
  await deleteNote('b.md');
  assert.deepEqual(seen, ['warned']);
  // No flag, no warning.
  resetHistoryWarningForTest();
  mockFetch(async () => Response.json({ path: 'a.md', name: 'a', content: 'x', updated_at: '', mtime: 2, hash: 'h' }));
  await saveNote('a.md', 'x');
  assert.deepEqual(seen, ['warned']);
  setHistoryWarningHandler(null);
});

test('emptyTrash sends exactly the listed ids', async () => {
  let body = '';
  mockFetch(async (_url, init) => {
    body = String(init.body);
    return Response.json({ removed: 2 });
  });
  await emptyTrash(['a', 'b']);
  assert.deepEqual(JSON.parse(body), { ids: ['a', 'b'] });
});

// PR 3 (S-M6): the server copy of unsaved text.
test('drafts: put, get (404 = none), list and delete use the drafts API', async () => {
  const { putDraft, getDraft, listDrafts, deleteDraft } = await import('../src/api/client.ts');
  const seen: { url: string; method: string; body?: string }[] = [];
  mockFetch(async (url, init) => {
    seen.push({ url, method: init.method || 'GET', body: init.body as string | undefined });
    if (url === '/api/drafts' && (init.method || 'GET') === 'GET') {
      return Response.json({ root_id: 'r1', drafts: [{ root_id: 'r1', path: 'a.md', base_hash: null, saved_at: 3 }] });
    }
    if (url.startsWith('/api/drafts/item')) {
      if (url.includes('missing')) return Response.json({ detail: 'none' }, { status: 404 });
      return Response.json({ root_id: 'r1', path: 'a b.md', text: 'typed', base_hash: 'h', saved_at: 4 });
    }
    return Response.json({ saved: true, deleted: true });
  });
  await putDraft({ rootId: 'r1', path: 'a b.md', text: 'typed', baseHash: 'h', savedAt: 4 });
  assert.equal(seen[0].method, 'PUT');
  assert.deepEqual(JSON.parse(seen[0].body!), { root_id: 'r1', path: 'a b.md', text: 'typed', saved_at: 4, base_hash: 'h' });
  assert.deepEqual(await getDraft('r1', 'a b.md'), { rootId: 'r1', path: 'a b.md', text: 'typed', baseHash: 'h', savedAt: 4 });
  assert.equal(seen[1].url, '/api/drafts/item?root_id=r1&path=a%20b.md');
  assert.equal(await getDraft('r1', 'missing.md'), null);
  assert.deepEqual(await listDrafts(), { rootId: 'r1', drafts: [{ rootId: 'r1', path: 'a.md', savedAt: 3 }] });
  await deleteDraft('r1', 'dir/a.md', ['h1', 'h2']);
  assert.equal(seen.at(-1)!.url, '/api/drafts?root_id=r1&path=dir%2Fa.md&text_hash=h1%2Ch2');
  assert.equal(seen.at(-1)!.method, 'DELETE');
});

test('drafts: a closing page sends small drafts with keepalive and the token, big ones not at all', async () => {
  const { putDraftKeepalive, listDrafts, KEEPALIVE_MAX_BYTES } = await import('../src/api/client.ts');
  const sent: RequestInit[] = [];
  mockFetch(async (url, init) => {
    if (url === '/api/drafts' && init.method === 'PUT') sent.push(init);
    return Response.json({ root_id: 'r1', drafts: [] });
  });
  await listDrafts(); // the token is in memory now
  assert.equal(putDraftKeepalive({ rootId: 'r1', path: 'n.md', text: 'last', savedAt: 1 }), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].keepalive, true);
  assert.equal(new Headers(sent[0].headers).get('X-StudyMD-Token'), 'tok');
  assert.equal(putDraftKeepalive({ rootId: 'r1', path: 'n.md', text: 'x'.repeat(KEEPALIVE_MAX_BYTES), savedAt: 1 }), false);
  assert.equal(sent.length, 1);
});

// S-M2: a note path always goes in `?path=`, so `Stats/x.md`, `folders/y.md` or `왜?.md` never
// look like another route, and `?`, `#`, `%`, `&` reach the server unchanged.
test('note calls put the path in the query, encoded', async () => {
  const seen: { url: string; method: string }[] = [];
  mockFetch(async (url, init) => {
    seen.push({ url, method: init.method ?? 'GET' });
    return Response.json({ path: 'x', name: 'x', content: '', updated_at: '', moved_to_trash: true });
  });
  const name = 'Stats/왜 그럴까? #1 100% a&b.md';
  await getNote(name);
  await getNoteMeta(name);
  await saveNote(name, 'x');
  await renameNote(name, 'new.md');
  await deleteNote(name);
  await deleteFolder('folders/Q&A: x', true);
  const q = encodeURIComponent(name);
  assert.deepEqual(seen, [
    { url: `/api/note?path=${q}`, method: 'GET' },
    { url: `/api/note?path=${q}&meta=1`, method: 'GET' },
    { url: `/api/note?path=${q}`, method: 'PUT' },
    { url: `/api/note?path=${q}`, method: 'PATCH' },
    { url: `/api/note?path=${q}`, method: 'DELETE' },
    { url: `/api/notes/folders?path=${encodeURIComponent('folders/Q&A: x')}&recursive=true`, method: 'DELETE' },
  ]);
  assert.equal(new URL(seen[0].url, 'http://x').searchParams.get('path'), name);
});
