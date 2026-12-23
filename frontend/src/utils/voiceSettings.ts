import type { VoiceSettings } from '../types.ts';

/** The server's voice defaults (config.rs VoiceSettings::default). */
export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  engine: 'openai',
  voice: '',
  speed: 1,
  local_base: '',
  stt_model: '',
  tts_model: '',
  barge_in: true,
};

/** The saved voice settings, or the defaults when an older server sends none. */
export function voiceSettingsOrDefault(v: VoiceSettings | undefined | null): VoiceSettings {
  return v ? v : { ...DEFAULT_VOICE_SETTINGS };
}
