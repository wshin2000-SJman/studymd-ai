import test from 'node:test';
import assert from 'node:assert/strict';
import { detectLang, getLang, setLang, t } from '../src/i18n/index.ts';
import { ko } from '../src/i18n/ko.ts';
import { en } from '../src/i18n/en.ts';

test('detectLang picks saved, then browser, then ko without a browser', () => {
  assert.equal(detectLang('en', 'ko-KR'), 'en');
  assert.equal(detectLang('ko', 'en-US'), 'ko');
  assert.equal(detectLang(null, 'ko-KR'), 'ko');
  assert.equal(detectLang(null, 'en-US'), 'en');
  assert.equal(detectLang('xx', 'fr'), 'en');
  assert.equal(detectLang(null, undefined), 'ko');
  assert.equal(detectLang(null, 'en-US', true), 'ko');
  assert.equal(detectLang('en', 'ko-KR', true), 'en');
});

test('node default language is ko and setLang switches the dictionary', () => {
  assert.equal(getLang(), 'ko');
  setLang('en');
  assert.equal(t(), en);
  setLang('ko');
  assert.equal(t(), ko);
});

test('en has the same keys as ko and no Hangul', () => {
  assert.deepEqual(Object.keys(en), Object.keys(ko));
  for (const [k, v] of Object.entries(en)) {
    const s = typeof v === 'function' ? (v as (...a: unknown[]) => string)('A', 'B', 3, 4) : v;
    assert.ok(typeof s === 'string' && s.length > 0, k);
    assert.ok(!/[가-힣]/.test(s), `${k} has Hangul`);
  }
});
