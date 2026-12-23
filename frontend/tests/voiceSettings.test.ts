import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_VOICE_SETTINGS, voiceSettingsOrDefault } from '../src/utils/voiceSettings.ts';

test('missing voice settings fall back to the server defaults', () => {
  assert.deepEqual(voiceSettingsOrDefault(undefined), {
    engine: 'openai',
    voice: '',
    speed: 1,
    local_base: '',
    stt_model: '',
    tts_model: '',
    barge_in: true,
  });
  // a fresh copy each time
  assert.notEqual(voiceSettingsOrDefault(null), DEFAULT_VOICE_SETTINGS);
});

test('saved voice settings are returned as they are', () => {
  const v = { ...DEFAULT_VOICE_SETTINGS, engine: 'local', speed: 1.5 };
  assert.equal(voiceSettingsOrDefault(v), v);
});
