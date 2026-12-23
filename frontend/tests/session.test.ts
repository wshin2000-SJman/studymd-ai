import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RELAUNCH_PATH, TOKEN_KEY, forgetToken, launchCodeFrom, obtainToken, withoutLaunch, type SessionEnv } from '../src/api/session.ts';

function memoryStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    map: m,
  };
}

interface Seen {
  bodies: unknown[];
  replaced: string[];
  loaded: string[];
}

function env(opts: {
  href: string;
  storage?: ReturnType<typeof memoryStorage> | null;
  answer: (code: string) => Response;
  keepOpen?: () => boolean;
}): { env: SessionEnv; seen: Seen } {
  const seen: Seen = { bodies: [], replaced: [], loaded: [] };
  const u = new URL(opts.href);
  return {
    seen,
    env: {
      storage: opts.storage === undefined ? memoryStorage() : opts.storage,
      search: u.search,
      href: opts.href,
      fetchFn: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        assert.equal(String(input), '/api/session');
        assert.equal(init.method, 'POST');
        const body = JSON.parse(String(init.body)) as { code: string };
        seen.bodies.push(body);
        return opts.answer(body.code);
      }) as typeof fetch,
      replaceUrl: (url) => seen.replaced.push(url),
      loadUrl: (url) => seen.loaded.push(url),
      keepOpen: opts.keepOpen,
    },
  };
}

const ok = () => Response.json({ token: 'tok-1' });
const refused = () => new Response('{}', { status: 401 });

test('reads and removes the launch code from the address', () => {
  assert.equal(launchCodeFrom('?launch=abc&x=1'), 'abc');
  assert.equal(launchCodeFrom('?x=1'), null);
  assert.equal(launchCodeFrom(''), null);
  assert.equal(withoutLaunch('http://127.0.0.1:8000/?launch=abc'), '/');
  assert.equal(withoutLaunch('http://127.0.0.1:8000/?x=1&launch=abc#h'), '/?x=1#h');
});

test('a launch link trades its code once, keeps the token in this tab and cleans the address', async () => {
  const storage = memoryStorage();
  const { env: e, seen } = env({ href: 'http://127.0.0.1:8000/?launch=code1', storage, answer: (c) => (c === 'code1' ? ok() : refused()) });
  assert.equal(await obtainToken(e), 'tok-1');
  assert.deepEqual(seen.bodies, [{ code: 'code1' }]);
  assert.equal(storage.map.get(TOKEN_KEY), 'tok-1');
  assert.deepEqual(seen.replaced, ['/']);
  assert.deepEqual(seen.loaded, []);
});

test('a reload uses the kept token and asks the server nothing', async () => {
  const storage = memoryStorage({ [TOKEN_KEY]: 'tok-kept' });
  const { env: e, seen } = env({ href: 'http://127.0.0.1:8000/', storage, answer: ok });
  assert.equal(await obtainToken(e), 'tok-kept');
  assert.deepEqual(seen.bodies, []);
});

test('a used or expired link without a kept token loads the link again (the server shows the expired page)', async () => {
  const { env: e, seen } = env({ href: 'http://127.0.0.1:8000/?launch=used', answer: refused });
  assert.equal(await obtainToken(e), '');
  assert.deepEqual(seen.loaded, ['http://127.0.0.1:8000/?launch=used']);
  assert.deepEqual(seen.replaced, []);
});

test('a used link in a tab that already has its token keeps working', async () => {
  const storage = memoryStorage({ [TOKEN_KEY]: 'tok-kept' });
  const { env: e, seen } = env({ href: 'http://127.0.0.1:8000/?launch=used', storage, answer: refused });
  assert.equal(await obtainToken(e), 'tok-kept');
  assert.deepEqual(seen.replaced, ['/']);
  assert.deepEqual(seen.loaded, []);
});

test('a tab opened by hand at / has no token: it goes to the "reopen the app" page', async () => {
  const storage = memoryStorage();
  const { env: e, seen } = env({ href: 'http://127.0.0.1:8000/', storage, answer: refused });
  assert.equal(await obtainToken(e), '');
  assert.deepEqual(seen.bodies, [{ code: '' }]);
  assert.equal(storage.map.has(TOKEN_KEY), false);
  assert.deepEqual(seen.loaded, [RELAUNCH_PATH]);
});

test('no answer at all (network): stays on the page, no redirect', async () => {
  const { env: e, seen } = env({ href: 'http://127.0.0.1:8000/', answer: () => { throw new Error('down'); } });
  assert.equal(await obtainToken(e), '');
  assert.deepEqual(seen.loaded, []);
});

test('the dev server (no link) still gets its token', async () => {
  const { env: e } = env({ href: 'http://localhost:5173/', answer: ok });
  assert.equal(await obtainToken(e), 'tok-1');
});

test('no sessionStorage (blocked): the token still comes from the link', async () => {
  const { env: e } = env({ href: 'http://127.0.0.1:8000/?launch=code1', storage: null, answer: ok });
  assert.equal(await obtainToken(e), 'tok-1');
});

test('a token that stopped working is forgotten', () => {
  const storage = memoryStorage({ [TOKEN_KEY]: 'old' });
  forgetToken({ storage });
  assert.equal(storage.map.has(TOKEN_KEY), false);
});

test('a launch code refused for another reason (403) or not answered: no reload of the link (it may still wait)', async () => {
  for (const answer of [() => new Response('{}', { status: 403 }), () => { throw new Error('down'); }]) {
    const { env: e, seen } = env({ href: 'http://127.0.0.1:8000/?launch=waiting', answer });
    assert.equal(await obtainToken(e), '');
    assert.deepEqual(seen.loaded, [RELAUNCH_PATH], 'the "reopen the app" page, once');
    assert.equal(seen.loaded.includes('http://127.0.0.1:8000/?launch=waiting'), false);
  }
});

test('a restarted app with unsaved text: the page stays (the app keeps the text and shows a banner)', async () => {
  let asked = 0;
  const { env: e, seen } = env({ href: 'http://127.0.0.1:8000/', answer: refused, keepOpen: () => { asked += 1; return true; } });
  assert.equal(await obtainToken(e), '');
  assert.equal(asked, 1);
  assert.deepEqual(seen.loaded, [], 'no navigation away from unsaved text');
});

test('a restarted app with nothing unsaved: goes to the "reopen the app" page', async () => {
  const { env: e, seen } = env({ href: 'http://127.0.0.1:8000/', answer: refused, keepOpen: () => false });
  assert.equal(await obtainToken(e), '');
  assert.deepEqual(seen.loaded, [RELAUNCH_PATH]);
});
