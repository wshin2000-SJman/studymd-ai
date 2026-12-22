import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { getLinksFeature, setLinksFeature } from '../src/utils/linksFeature.ts';

const g = globalThis as unknown as { localStorage?: unknown; window?: unknown };
let store: Map<string, string>;
let events: string[];

beforeEach(() => {
  store = new Map();
  events = [];
  g.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  g.window = { dispatchEvent: (e: Event) => void events.push(e.type) };
});

test('feature off by default', () => {
  assert.equal(getLinksFeature(), false);
});

test('set then get', () => {
  setLinksFeature(true);
  assert.equal(getLinksFeature(), true);
  assert.equal(store.get('studymd_links_feature'), '1');
  assert.deepEqual(events, ['studymd-links-feature']);
  setLinksFeature(false);
  assert.equal(getLinksFeature(), false);
});

test('bad storage', () => {
  g.localStorage = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
  };
  assert.equal(getLinksFeature(), false);
  assert.doesNotThrow(() => setLinksFeature(true));
});
