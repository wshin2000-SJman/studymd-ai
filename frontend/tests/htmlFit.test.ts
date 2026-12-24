import { test } from 'node:test';
import assert from 'node:assert/strict';
import { declaresViewport, fitScale, PROBE_WIDTH } from '../src/utils/htmlFit.ts';

test('fitScale shrinks wide content to the view', () => {
  assert.ok(Math.abs(fitScale(1024, 400) - 0.39) < 0.01);
});

test('fitScale never enlarges', () => {
  assert.equal(fitScale(300, 400), 1);
  assert.equal(fitScale(400, 400), 1);
});

test('fitScale with no content width is 1', () => {
  assert.equal(fitScale(0, 400), 1);
  assert.equal(fitScale(-5, 400), 1);
  assert.equal(fitScale(Number.NaN, 400), 1);
});

test('fitScale with no view width is 1', () => {
  assert.equal(fitScale(1024, 0), 1);
});

test('probe width is 1024', () => {
  assert.equal(PROBE_WIDTH, 1024);
});

test('declaresViewport finds the meta tag in head', () => {
  assert.equal(declaresViewport('<html><head><meta name="viewport" content="width=device-width"></head>'), true);
  assert.equal(declaresViewport("<HEAD><META NAME='Viewport' CONTENT='width=device-width'>"), true);
  assert.equal(declaresViewport('<meta content="width=device-width" name=viewport>'), true);
});

test('declaresViewport ignores pages without it', () => {
  assert.equal(declaresViewport('<html><head><title>x</title></head><body>viewport</body>'), false);
  assert.equal(declaresViewport(''), false);
  assert.equal(declaresViewport('<meta name="description" content="viewport">'), false);
});

test('declaresViewport stops at the body', () => {
  assert.equal(declaresViewport('<head></head><body><meta name="viewport" content="x"></body>'), false);
});
