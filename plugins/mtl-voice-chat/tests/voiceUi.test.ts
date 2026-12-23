import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  startErrorKind,
  stateKey,
  engineProblem,
  engineReady,
  cleanFolder,
  folderFromConfig,
  clampSpeed,
  StartError,
} from '../src/voiceUi.ts';

const domErr = (name: string) => Object.assign(new Error('x'), { name });

test('startErrorKind_permission', () => {
  assert.equal(startErrorKind(domErr('NotAllowedError')), 'micDenied');
  assert.equal(startErrorKind(domErr('PermissionDeniedError')), 'micDenied');
});

test('startErrorKind_security_error_is_unsupported', () => {
  // SecurityError = not allowed here at all (insecure page, policy), not a user refusal.
  assert.equal(startErrorKind(domErr('SecurityError')), 'unsupported');
});

test('startErrorKind_no_mic', () => {
  assert.equal(startErrorKind(domErr('NotFoundError')), 'micMissing');
  assert.equal(startErrorKind(domErr('NotReadableError')), 'micMissing');
  assert.equal(startErrorKind(domErr('OverconstrainedError')), 'micMissing');
});

test('startErrorKind_everything_else_is_unsupported', () => {
  assert.equal(startErrorKind(new Error('no available backend found')), 'unsupported');
  assert.equal(startErrorKind(new TypeError('AudioWorklet')), 'unsupported');
  assert.equal(startErrorKind('boom'), 'unsupported');
  assert.equal(startErrorKind(null), 'unsupported');
});

test('startErrorKind_keeps_kind_of_StartError', () => {
  assert.equal(startErrorKind(new StartError('micDenied', 'm')), 'micDenied');
  const e = new StartError('unsupported', 'msg');
  assert.equal(e.message, 'msg');
  assert.ok(e instanceof Error);
});

test('stateKey', () => {
  assert.equal(stateKey('idle'), null);
  assert.equal(stateKey('starting'), 'stStarting');
  assert.equal(stateKey('listening'), 'stListening');
  assert.equal(stateKey('transcribing'), 'stTranscribing');
  assert.equal(stateKey('thinking'), 'stThinking');
  assert.equal(stateKey('speaking'), 'stSpeaking');
  assert.equal(stateKey('ending'), 'stEnding');
  assert.equal(stateKey('ended'), 'stEnded');
});

const voice = (engine: string, local_base = '') => ({
  engine,
  voice: '',
  speed: 1,
  local_base,
  stt_model: '',
  tts_model: '',
  barge_in: true,
});

test('engineProblem', () => {
  assert.equal(engineProblem(voice('openai'), { openai: false }), 'needOpenaiKey');
  assert.equal(engineProblem(voice('openai'), {}), 'needOpenaiKey');
  assert.equal(engineProblem(voice('openai'), { openai: true }), null);
  assert.equal(engineProblem(voice('gemini'), { gemini: false, openai: true }), 'needGeminiKey');
  assert.equal(engineProblem(voice('gemini'), { gemini: true }), null);
  assert.equal(engineProblem(voice('local'), {}), 'needLocalBase');
  assert.equal(engineProblem(voice('local', '   '), {}), 'needLocalBase');
  assert.equal(engineProblem(voice('local', 'http://127.0.0.1:8880'), {}), null);
});

test('engineReady', () => {
  assert.equal(engineReady(voice('openai'), { openai: true }), true);
  assert.equal(engineReady(voice('openai'), {}), false);
  assert.equal(engineReady(voice('local', 'http://x'), {}), true);
  assert.equal(engineReady(voice('local'), {}), false);
});

test('cleanFolder', () => {
  assert.equal(cleanFolder('  음성대화 ', 'ko'), '음성대화');
  assert.equal(cleanFolder('/a/b/', 'ko'), 'a/b');
  assert.equal(cleanFolder('a\\b', 'en'), 'a/b');
  assert.equal(cleanFolder('', 'ko'), '음성대화');
  assert.equal(cleanFolder(' / ', 'en'), 'VoiceLogs');
  assert.equal(cleanFolder(' a / b ', 'en'), 'a/b');
});

test('cleanFolder_rejects_dot_and_empty_parts', () => {
  assert.equal(cleanFolder('..', 'ko'), null);
  assert.equal(cleanFolder('a/../b', 'ko'), null);
  assert.equal(cleanFolder('a\\..', 'ko'), null);
  assert.equal(cleanFolder('./a', 'ko'), null);
  assert.equal(cleanFolder('a//b', 'ko'), null);
  assert.equal(cleanFolder('a/ /b', 'ko'), null);
  assert.equal(cleanFolder('a..b', 'ko'), 'a..b');
});

test('folderFromConfig', () => {
  assert.equal(folderFromConfig({ folder: 'X' }), 'X');
  assert.equal(folderFromConfig({ folder: '  ' }), null);
  assert.equal(folderFromConfig({ folder: 3 }), null);
  assert.equal(folderFromConfig(null), null);
  assert.equal(folderFromConfig('x'), null);
  assert.equal(folderFromConfig({}), null);
});

test('clampSpeed', () => {
  assert.equal(clampSpeed(1), 1);
  assert.equal(clampSpeed(0.1), 0.5);
  assert.equal(clampSpeed(9), 2);
  assert.equal(clampSpeed(Number.NaN), 1);
  assert.equal(clampSpeed(1.234), 1.2);
});
