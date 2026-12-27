// What the app hands to each web plugin's `activate(host)`.
// Plugins run in this page with the app's full rights: their code can read the session token
// (sessionStorage) and call any /api route, so a plugin can read and change every note and setting.
// Only signed official plugins are installed for that reason. Accepting third-party plugins needs an
// isolation design first (e.g. a sandboxed iframe talking through messages); see
// docs/superpowers/specs/2026-12-22-plugin-framework-design.md section 4 and the 2026-12-28 audit F7.
// This object is the supported, stable surface, not a security boundary.
import { getLang, subscribe } from '../i18n/index.ts';
import type { InstalledPlugin, NoteContent, VoiceSettings } from '../types.ts';
import { loadIncludeNote } from '../utils/chatPrefs.ts';

/** Supported calls for plugins (the session token header is added for them). Not a security boundary:
 *  plugin code runs in this page and could read the token and call /api itself. */
export interface HostApi {
  createNote(name: string, content: string): Promise<NoteContent>;
  saveNote(path: string, content: string, baseMtime: number): Promise<NoteContent>;
  streamChat(
    params: { messages: { role: 'user' | 'assistant'; content: string }[]; style?: 'voice' },
    cb: { onDelta(s: string): void; onDone(): void; onError(e: string): void },
    signal?: AbortSignal
  ): Promise<void>;
  transcribe(wav: Blob, signal?: AbortSignal): Promise<string>;
  speak(text: string, signal?: AbortSignal): Promise<Blob>;
  getVoiceSettings(): Promise<{ voice: VoiceSettings; hasLocalKey: boolean; hasKey: Record<string, boolean> }>;
  /** Always sends the whole block (the server resets omitted fields). */
  setVoiceSettings(voice: VoiceSettings, localKey?: string): Promise<void>;
}

export interface MtlHost {
  appVersion: string;
  lang(): 'ko' | 'en';
  /** Called after the UI language changes; returns an unsubscribe function. */
  onLangChange(cb: () => void): () => void;
  /** topBar: next to the note toolbar buttons. header: the app's top header, always visible. overlay: fixed layer over the whole page. */
  slots: { topBar: HTMLElement; overlay: HTMLElement; header: HTMLElement };
  /** Opens a note like the note list does (saves pending edits first). */
  openNote(path: string): Promise<void>;
  /** Reloads the note list. */
  refreshNotes(): Promise<void>;
  api: HostApi;
  notify(message: string): void;
  currentNote(): { path: string; name: string } | null;
  /** The chat panel's "현재 노트 내용 참고" checkbox. */
  includeNoteInChat(): boolean;
  /** This plugin's own settings, stored by the server. */
  config: { get(): Promise<unknown>; set(value: unknown): Promise<void> };
}

export interface HostDeps {
  appVersion: string;
  slots: MtlHost['slots'];
  openNote(path: string): Promise<void>;
  refreshNotes(): Promise<void>;
  api: HostApi;
  notify(m: string): void;
  currentNote(): { path: string; name: string } | null;
  getConfig(id: string): Promise<unknown>;
  setConfig(id: string, v: unknown): Promise<void>;
}

export function createHost(pluginId: string, deps: HostDeps): MtlHost {
  return {
    appVersion: deps.appVersion,
    lang: getLang,
    onLangChange: subscribe,
    slots: deps.slots,
    openNote: deps.openNote,
    refreshNotes: deps.refreshNotes,
    api: deps.api,
    notify: deps.notify,
    currentNote: deps.currentNote,
    includeNoteInChat: loadIncludeNote,
    config: {
      get: () => deps.getConfig(pluginId),
      set: (value) => deps.setConfig(pluginId, value),
    },
  };
}

/** Server address of a plugin's entry module. */
export function pluginEntryUrl(p: InstalledPlugin): string {
  const path = p.entry.split('/').map(encodeURIComponent).join('/');
  return `/api/plugins/files/${encodeURIComponent(p.id)}/${path}`;
}
