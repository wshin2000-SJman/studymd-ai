import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createClientLogger,
  entryFromError,
  installGlobalErrorReporting,
  pathOnly,
  MAX_MESSAGE_CHARS,
  NON_ERROR_CHARS,
  type ClientLogEntry,
} from '../src/utils/clientLog.ts';

test('pathOnly keeps the path, never the launch secret in the query', () => {
  assert.equal(pathOnly('http://127.0.0.1:8000/?launch=0123abcd'), '/');
  assert.equal(pathOnly('http://127.0.0.1:8000/assets/index-x.js?v=1#h'), '/assets/index-x.js');
  assert.equal(pathOnly('/notes/a?b=1'), '/notes/a');
});

test('entryFromError: Error, string and object; long messages are cut', () => {
  const e = entryFromError(new TypeError('x is undefined'), 'panel sidebar');
  assert.equal(e.level, 'error');
  assert.equal(e.message, 'panel sidebar: TypeError: x is undefined');
  assert.ok(e.stack && e.stack.includes('x is undefined'));
});

test('non-Error values: only the type name and a short String(value), never their fields', () => {
  assert.equal(entryFromError('plain', 'w').message, 'w: string: plain');
  const note = { path: 'a.md', content: 'my secret diary text' };
  const e = entryFromError(note, 'w');
  assert.equal(e.message, 'w: Object: [object Object]');
  assert.ok(!e.message.includes('secret diary'));
  class SaveFailure { content = 'diary'; }
  assert.equal(entryFromError(new SaveFailure(), 'w').message, 'w: SaveFailure: [object Object]');
  assert.equal(entryFromError(null, 'w').message, 'w: null: null');
  assert.equal(entryFromError(42, 'w').message, 'w: number: 42');
  const long = entryFromError('y'.repeat(10_000), 'w');
  assert.ok(long.message.length <= 'w: string: '.length + NON_ERROR_CHARS + '…(cut)'.length, long.message.length.toString());
  assert.ok(long.message.endsWith('…(cut)'));
  // An Error's own message is still capped at MAX_MESSAGE_CHARS.
  const big = entryFromError(new Error('z'.repeat(10_000)), 'w');
  assert.ok(big.message.length <= MAX_MESSAGE_CHARS + 10);
});

test('logger sends only the page path, drops repeats within a minute and keeps to 20 a minute', () => {
  const sent: ClientLogEntry[] = [];
  let t = 0;
  const log = createClientLogger((e) => sent.push(e), () => t, () => 'http://127.0.0.1:8000/?launch=secret');
  assert.equal(log({ level: 'error', message: 'a' }), true);
  assert.equal(sent[0].url, '/');
  assert.equal(log({ level: 'error', message: 'a' }), false, 'same message again right away');
  for (let i = 0; i < 30; i++) log({ level: 'error', message: `m${i}` });
  assert.equal(sent.length, 20);
  t = 61_000;
  assert.equal(log({ level: 'error', message: 'a' }), true, 'a minute later it may come again');
});

test('a sender that throws never breaks the page', () => {
  const log = createClientLogger(() => {
    throw new Error('network');
  });
  assert.doesNotThrow(() => log({ level: 'error', message: 'x' }));
});

test('window error and unhandledrejection are reported and can be removed', () => {
  const handlers = new Map<string, (ev: unknown) => void>();
  const target = {
    addEventListener: (type: string, fn: (ev: unknown) => void) => handlers.set(type, fn),
    removeEventListener: (type: string) => handlers.delete(type),
  };
  const got: Array<[unknown, string]> = [];
  const off = installGlobalErrorReporting(target, (err, where) => got.push([err, where]));
  const boom = new Error('boom');
  handlers.get('error')!({ error: boom, message: 'boom' });
  handlers.get('error')!({ message: 'Script error.', filename: 'http://127.0.0.1:8000/assets/a.js?q=1', lineno: 3, colno: 4 });
  handlers.get('unhandledrejection')!({ reason: 'nope' });
  assert.deepEqual(got, [
    [boom, 'window.onerror'],
    ['Script error. (/assets/a.js:3:4)', 'window.onerror'],
    ['nope', 'unhandledrejection'],
  ]);
  off();
  assert.equal(handlers.size, 0);
});
