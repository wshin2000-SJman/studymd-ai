import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLayout, layoutGraph } from '../src/utils/forceLayout.ts';

const dist = (r: { x: Float32Array; y: Float32Array }, a: number, b: number) =>
  Math.hypot(r.x[a] - r.x[b], r.y[a] - r.y[b]);

test('layout is deterministic', () => {
  const a = layoutGraph(5, [[0, 1], [1, 2]], { seed: 7 });
  const b = layoutGraph(5, [[0, 1], [1, 2]], { seed: 7 });
  assert.deepEqual(Array.from(a.x), Array.from(b.x));
  assert.deepEqual(Array.from(a.y), Array.from(b.y));
});

test('linked nodes end closer than unlinked', () => {
  const r = layoutGraph(3, [[0, 1]], { seed: 1 });
  assert.ok(dist(r, 0, 1) < dist(r, 0, 2));
  assert.ok(dist(r, 0, 1) < dist(r, 1, 2));
});

test('layout keeps the iteration cap', () => {
  const edges: [number, number][] = [];
  for (let i = 1; i < 2000; i++) edges.push([i - 1, i]);
  const r = layoutGraph(2000, edges, { iterations: 50, seed: 3 });
  assert.equal(r.iterations, 50);
  assert.equal(r.x.length, 2000);
  for (let i = 0; i < 2000; i++) assert.ok(Number.isFinite(r.x[i]) && Number.isFinite(r.y[i]));
});

test('empty and single node', () => {
  assert.equal(layoutGraph(0, []).x.length, 0);
  const one = layoutGraph(1, []);
  assert.ok(Number.isFinite(one.x[0]));
});

test('stepping in slices gives the same layout as one run', () => {
  const edges: [number, number][] = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5]];
  const whole = layoutGraph(8, edges, { iterations: 40, seed: 5 });
  const s = createLayout(8, edges, { iterations: 40, seed: 5 });
  let slices = 0;
  while (!s.step(7)) slices++;
  assert.equal(slices, 5); // 40 iterations in slices of 7: 5 unfinished, the 6th finishes
  assert.equal(s.done, 40);
  assert.deepEqual(Array.from(s.x), Array.from(whole.x));
  assert.deepEqual(Array.from(s.y), Array.from(whole.y));
});

test('big graphs run fewer iterations by default', () => {
  assert.equal(createLayout(2000, []).total, 120);
  assert.equal(createLayout(100, []).total, 300);
});
