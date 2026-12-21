import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FREE_BLOCK_MSG,
  UNSUPPORTED_MSG,
  effectiveProvider,
  isFreeTarget,
  hasPaidOnlyInfo,
  isPaidOnly,
  webSearchBlockReason,
  webSearchAutoOff,
} from '../src/utils/aiAccess.ts';
import type { AppSettings } from '../src/types.ts';

function mk(over: Partial<AppSettings> = {}): AppSettings {
  return {
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    api_keys_masked: {},
    has_api_keys: {},
    api_base: '',
    notes_dir: '',
    system_prompt: '',
    presets: {},
    ...over,
  };
}

test('effectiveProvider follows the server routing rule', () => {
  assert.equal(effectiveProvider('gemini/gemini-3.8-flash', 'openai'), 'gemini');
  assert.equal(effectiveProvider('openai/gpt', 'openrouter'), 'openrouter');
  assert.equal(effectiveProvider('meta/llama', 'openrouter'), 'openrouter');
  assert.equal(effectiveProvider('plain', 'anthropic'), 'anthropic');
  assert.equal(effectiveProvider('vertex_ai/x', 'openai'), 'gemini');
  assert.equal(effectiveProvider('ollama_chat/x', 'openai'), 'ollama');
  assert.equal(effectiveProvider('openai/gpt', 'custom'), 'custom');
  assert.equal(effectiveProvider(' Gemini/x ', 'OpenAI'), 'gemini');
});

test('isFreeTarget routes by prefix', () => {
  assert.equal(isFreeTarget(mk({ free_keys: {} }), 'openrouter/x:free'), true);
  assert.equal(isFreeTarget(mk({ free_keys: {} }), 'openrouter/x:FREE'), true);
  assert.equal(isFreeTarget(mk({ free_keys: { gemini: true } }), 'gemini-3.8-flash'), true);
  assert.equal(isFreeTarget(mk({ free_keys: { gemini: true } }), 'anthropic/claude'), false);
  assert.equal(isFreeTarget(mk(), 'gemini-3.8-flash'), false);
  assert.equal(isFreeTarget(mk({ free_keys: {} }), 'x:free'), false);
});

test('webSearchBlockReason', () => {
  const old = mk({ provider: 'openai' });
  assert.equal(webSearchBlockReason(old, 'gpt-x'), UNSUPPORTED_MSG('OpenAI'));
  assert.equal(webSearchBlockReason(mk(), 'gemini-3.8-flash'), UNSUPPORTED_MSG('Gemini'));
  const wsp = ['gemini', 'anthropic', 'openrouter'];
  assert.equal(
    webSearchBlockReason(mk({ web_search_providers: wsp, free_keys: { gemini: true } }), 'gemini-3.8-flash'),
    FREE_BLOCK_MSG
  );
  assert.equal(webSearchBlockReason(mk({ web_search_providers: wsp }), 'gemini-3.8-flash'), null);
  assert.equal(
    webSearchBlockReason(mk({ provider: 'ollama', web_search_providers: wsp }), 'llama'),
    UNSUPPORTED_MSG('Ollama')
  );
  assert.equal(
    webSearchBlockReason(mk({ provider: 'custom', web_search_providers: wsp }), 'm'),
    UNSUPPORTED_MSG('사용자 지정')
  );
  assert.equal(UNSUPPORTED_MSG('Claude'), '지금 고른 AI(Claude)는 이 앱에서 웹 검색을 지원하지 않습니다.');
});

test('isPaidOnly', () => {
  const s = mk({ paid_only_models: ['gemini/gemini-4-neon'] });
  assert.equal(isPaidOnly(s, 'gemini-4-neon'), true);
  assert.equal(isPaidOnly(s, 'gemini/gemini-4-neon'), true);
  assert.equal(isPaidOnly(s, 'gemini-3.8-flash'), false);
  assert.equal(isPaidOnly(mk(), 'gemini-4-neon'), false);
  const viaOpenRouter = mk({ provider: 'openrouter', paid_only_models: ['gemini/gemini-4-neon'] });
  assert.equal(isPaidOnly(viaOpenRouter, 'gemini/gemini-4-neon'), false);
});

test('hasPaidOnlyInfo is per provider', () => {
  const s = mk({ paid_only_models: ['gemini/gemini-4-neon'] });
  assert.equal(hasPaidOnlyInfo(s, 'gemini'), true);
  assert.equal(hasPaidOnlyInfo(s, 'Gemini'), true);
  assert.equal(hasPaidOnlyInfo(s, 'openai'), false);
  assert.equal(hasPaidOnlyInfo(mk(), 'gemini'), false);
});

test('webSearchAutoOff: only when switch is on and blocked; same reason toasts once', () => {
  assert.deepEqual(webSearchAutoOff(false, FREE_BLOCK_MSG, null), { turnOff: false, toast: null });
  assert.deepEqual(webSearchAutoOff(true, null, null), { turnOff: false, toast: null });
  assert.deepEqual(webSearchAutoOff(true, FREE_BLOCK_MSG, null), { turnOff: true, toast: FREE_BLOCK_MSG });
  assert.deepEqual(webSearchAutoOff(true, FREE_BLOCK_MSG, FREE_BLOCK_MSG), { turnOff: true, toast: null });
});

test('webSearchAutoOff: does nothing before settings are loaded', () => {
  assert.deepEqual(webSearchAutoOff(true, UNSUPPORTED_MSG('Gemini'), null, false), {
    turnOff: false,
    toast: null,
  });
  assert.deepEqual(webSearchAutoOff(true, UNSUPPORTED_MSG('Gemini'), null, true), {
    turnOff: true,
    toast: UNSUPPORTED_MSG('Gemini'),
  });
});
