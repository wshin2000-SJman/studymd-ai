// Pure helpers for the panel and the microphone (no DOM, so they are unit-tested in node).
import type { VoiceSettings } from './hostTypes.ts';
import type { Lang, StrKey } from './i18n.ts';
import type { State } from './session.ts';
import { defaultFolder } from './transcript.ts';

export type StartErrorKind = 'micDenied' | 'micMissing' | 'unsupported';

/** Thrown by the ears when listening cannot start; `message` is already the text for the user. */
export class StartError extends Error {
  readonly kind: StartErrorKind;
  constructor(kind: StartErrorKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = 'StartError';
  }
}

/** Why the microphone/VAD did not start: permission, no device, or the browser cannot run it. */
export function startErrorKind(e: unknown): StartErrorKind {
  if (e instanceof StartError) return e.kind;
  const name = (e as { name?: unknown } | null)?.name;
  // SecurityError (insecure page, blocked by policy) is not a refusal the user can undo: unsupported.
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'micDenied';
  if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError') return 'micMissing';
  return 'unsupported';
}

const STATE_KEYS: Record<State, StrKey | null> = {
  idle: null,
  starting: 'stStarting',
  listening: 'stListening',
  transcribing: 'stTranscribing',
  thinking: 'stThinking',
  speaking: 'stSpeaking',
  ending: 'stEnding',
  ended: 'stEnded',
};

export function stateKey(s: State): StrKey | null {
  return STATE_KEYS[s];
}

/** Why the chosen engine can't work yet (key not saved, no local address), or null. */
export function engineProblem(voice: VoiceSettings, hasKey: Record<string, boolean>): StrKey | null {
  if (voice.engine === 'openai' && hasKey.openai !== true) return 'needOpenaiKey';
  if (voice.engine === 'gemini' && hasKey.gemini !== true) return 'needGeminiKey';
  if (voice.engine === 'local' && !voice.local_base.trim()) return 'needLocalBase';
  return null;
}

export function engineReady(voice: VoiceSettings, hasKey: Record<string, boolean>): boolean {
  return engineProblem(voice, hasKey) === null;
}

/**
 * Folder typed in the settings: `/` separators, no leading/trailing slash; empty = default.
 * Null when a part is empty, `.` or `..`.
 */
export function cleanFolder(input: string, lang: Lang): string | null {
  const s = input.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
  if (!s) return defaultFolder(lang);
  const parts = s.split('/').map((p) => p.trim());
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return parts.join('/');
}

/** The saved folder from the plugin config, or null when there is none yet. */
export function folderFromConfig(cfg: unknown): string | null {
  if (!cfg || typeof cfg !== 'object') return null;
  const f = (cfg as { folder?: unknown }).folder;
  return typeof f === 'string' && f.trim() ? f.trim() : null;
}

/** Speaking speed the server accepts (0.5–2.0), one decimal. */
export function clampSpeed(v: number): number {
  if (!Number.isFinite(v)) return 1;
  return Math.round(Math.min(2, Math.max(0.5, v)) * 10) / 10;
}
