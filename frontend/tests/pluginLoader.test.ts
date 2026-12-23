import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlugins, type PluginModule } from '../src/plugins/loader.ts';
import type { MtlHost } from '../src/plugins/host.ts';
import type { InstalledPlugin } from '../src/types.ts';

function p(id: string, enabled = true, kind = 'web'): InstalledPlugin {
  return { id, name: { ko: id, en: id }, version: '0.1.0', enabled, kind, entry: 'web/index.js' };
}

const fakeHost = (pl: InstalledPlugin) => ({ appVersion: pl.id }) as unknown as MtlHost;

test('only enabled web plugins load', async () => {
  const urls: string[] = [];
  const ids = await loadPlugins(
    [p('a'), p('b', false), p('c', true, 'sidecar')],
    async (url) => {
      urls.push(url);
      return { activate() {} };
    },
    fakeHost,
    () => assert.fail('no error expected'),
  );
  assert.deepEqual(ids, ['a']);
  assert.deepEqual(urls, ['/api/plugins/files/a/web/index.js']);
});

test('a failing plugin does not stop the others', async () => {
  const errors: string[] = [];
  const modules: Record<string, () => Promise<PluginModule>> = {
    a: async () => {
      throw new Error('import failed');
    },
    b: async () => ({
      activate() {
        throw new Error('activate failed');
      },
    }),
    c: async () => ({ activate() {} }),
  };
  const ids = await loadPlugins(
    [p('a'), p('b'), p('c')],
    (url) => modules[url.split('/')[4]](),
    fakeHost,
    (pl) => errors.push(pl.id),
  );
  assert.deepEqual(errors, ['a', 'b']);
  assert.deepEqual(ids, ['c']);
});

test('a module without activate counts as a failure', async () => {
  const errors: string[] = [];
  const ids = await loadPlugins([p('a')], async () => ({}) as PluginModule, fakeHost, (pl) => errors.push(pl.id));
  assert.deepEqual(ids, []);
  assert.deepEqual(errors, ['a']);
});

test('activate gets the host for its own id', async () => {
  const seen: string[] = [];
  await loadPlugins(
    [p('x'), p('y')],
    async () => ({
      async activate(host: MtlHost) {
        seen.push(host.appVersion);
      },
    }),
    fakeHost,
    () => {},
  );
  assert.deepEqual(seen, ['x', 'y']);
});

test('an activate that never finishes does not block the next plugin', async () => {
  const errors: string[] = [];
  const modules: Record<string, PluginModule> = {
    a: { activate: () => new Promise<void>(() => {}) },
    b: { activate() {} },
  };
  const ids = await loadPlugins(
    [p('a'), p('b')],
    async (url) => modules[url.split('/')[4]],
    fakeHost,
    (pl) => errors.push(pl.id),
    20,
  );
  assert.deepEqual(errors, ['a']);
  assert.deepEqual(ids, ['b']);
});
