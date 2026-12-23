import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHost, pluginEntryUrl, type HostDeps } from '../src/plugins/host.ts';
import type { InstalledPlugin } from '../src/types.ts';

function plugin(id: string, entry: string): InstalledPlugin {
  return { id, name: { ko: 'a', en: 'a' }, version: '0.1.0', enabled: true, kind: 'web', entry };
}

const HEADER = {} as HTMLElement;

function deps(calls: string[]): HostDeps {
  return {
    appVersion: '1.0.4',
    slots: { topBar: {} as HTMLElement, overlay: {} as HTMLElement, header: HEADER },
    openNote: async (p) => {
      calls.push(`open:${p}`);
    },
    refreshNotes: async () => {
      calls.push('refresh');
    },
    api: {
      createNote: async (name, content) => {
        calls.push(`create:${name}:${content}`);
        return { path: name, name, content, mtime: 1 } as never;
      },
    } as unknown as HostDeps['api'],
    notify: () => {},
    currentNote: () => null,
    getConfig: async (id) => {
      calls.push(`get:${id}`);
      return { x: 1 };
    },
    setConfig: async (id, v) => {
      calls.push(`set:${id}:${JSON.stringify(v)}`);
    },
  };
}

function stubStorage(value: string | null) {
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => value,
    setItem: () => {},
  };
}

test('pluginEntryUrl encodes each path segment', () => {
  assert.equal(pluginEntryUrl(plugin('mtl-hello', 'web/a b.js')), '/api/plugins/files/mtl-hello/web/a%20b.js');
  assert.equal(pluginEntryUrl(plugin('p', 'index.js')), '/api/plugins/files/p/index.js');
});

test('createHost passes its plugin id to config get/set', async () => {
  const calls: string[] = [];
  const host = createHost('mtl-hello', deps(calls));
  assert.deepEqual(await host.config.get(), { x: 1 });
  await host.config.set({ y: 2 });
  assert.deepEqual(calls, ['get:mtl-hello', 'set:mtl-hello:{"y":2}']);
  assert.equal(host.appVersion, '1.0.4');
});

test('includeNoteInChat follows the chat checkbox (default on)', () => {
  const host = createHost('p', deps([]));
  stubStorage(null);
  assert.equal(host.includeNoteInChat(), true);
  stubStorage('0');
  assert.equal(host.includeNoteInChat(), false);
  stubStorage('1');
  assert.equal(host.includeNoteInChat(), true);
});

test('createHost exposes header slot and api', async () => {
  const calls: string[] = [];
  const host = createHost('p', deps(calls));
  assert.equal(host.slots.header, HEADER);
  await host.api.createNote('n', 'body');
  assert.deepEqual(calls, ['create:n:body']);
});

test('createHost openNote and refreshNotes call deps', async () => {
  const calls: string[] = [];
  const host = createHost('p', deps(calls));
  await host.openNote('a/b.md');
  await host.refreshNotes();
  assert.deepEqual(calls, ['open:a/b.md', 'refresh']);
});
