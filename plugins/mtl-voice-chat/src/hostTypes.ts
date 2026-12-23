// Subset of the host interface this plugin uses, copied by hand from
// frontend/src/plugins/host.ts and frontend/src/types.ts (the plugin must not import from frontend/).
export interface NoteContent {
  path: string;
  name: string;
  content: string;
  updated_at: string;
  /** File modified time (ms since epoch). Missing on older servers. */
  mtime?: number;
}

export interface VoiceSettings {
  engine: string;
  voice: string;
  speed: number;
  local_base: string;
  stt_model: string;
  tts_model: string;
  barge_in: boolean;
}

export interface HostApi {
  createNote(name: string, content: string): Promise<NoteContent>;
  saveNote(path: string, content: string, baseMtime: number): Promise<NoteContent>;
  streamChat(
    params: { messages: { role: 'user' | 'assistant'; content: string }[]; style?: 'voice' },
    cb: { onDelta(s: string): void; onDone(): void; onError(e: string): void },
    signal?: AbortSignal,
  ): Promise<void>;
  transcribe(wav: Blob, signal?: AbortSignal): Promise<string>;
  speak(text: string, signal?: AbortSignal): Promise<Blob>;
  getVoiceSettings(): Promise<{ voice: VoiceSettings; hasLocalKey: boolean; hasKey: Record<string, boolean> }>;
  /** Always sends the whole block (the server resets omitted fields). */
  setVoiceSettings(voice: VoiceSettings, localKey?: string): Promise<void>;
}

export interface MtlHost {
  lang(): 'ko' | 'en';
  onLangChange(cb: () => void): () => void;
  slots: { topBar: HTMLElement; overlay: HTMLElement; header: HTMLElement };
  openNote(path: string): Promise<void>;
  refreshNotes(): Promise<void>;
  api: HostApi;
  notify(message: string): void;
  config: { get(): Promise<unknown>; set(value: unknown): Promise<void> };
}
