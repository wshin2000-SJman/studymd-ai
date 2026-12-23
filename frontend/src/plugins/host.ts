// What the app hands to each web plugin's `activate(host)`.
// Plugins run in this page with full access; this object is the supported, stable surface.
import { getLang, subscribe } from '../i18n/index.ts';
import type { InstalledPlugin } from '../types.ts';
import { loadIncludeNote } from '../utils/chatPrefs.ts';

export interface MtlHost {
  appVersion: string;
  lang(): 'ko' | 'en';
  /** Called after the UI language changes; returns an unsubscribe function. */
  onLangChange(cb: () => void): () => void;
  /** topBar: next to the note toolbar buttons. overlay: fixed layer over the whole page. */
  slots: { topBar: HTMLElement; overlay: HTMLElement };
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
