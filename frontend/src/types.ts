export interface NoteSummary {
  path: string;
  name: string;
  updated_at: string;
  size: number;
  /** Missing from older servers: a note. */
  kind?: "md" | "html" | "pdf";
}

export interface NoteContent {
  path: string;
  name: string;
  content: string;
  updated_at: string;
  /** File modified time (ms since epoch). Missing on older servers. */
  mtime?: number;
  /** SHA-256 of the file's bytes; sent back as `base_hash` when saving (newer servers). */
  hash?: string;
  /** Which notes folder the note came from; sent back when saving (newer servers). */
  root_id?: string;
  /** The file is read-only: shown, never saved over (newer servers). */
  read_only?: boolean;
  /** Saved, but the replaced text couldn't be kept as an earlier version. */
  history_warning?: boolean;
}

/** Time, hash and read-only flag of a note (`GET /api/note?path=<path>&meta=1`). */
export interface NoteMeta {
  path: string;
  mtime: number;
  hash: string;
  root_id: string;
  read_only: boolean;
}

/** One earlier version of a note (in `.history` inside the notes folder). */
export interface HistoryVersion {
  /** The copy's name; pass it back to read or restore it. */
  id: string;
  /** When it was kept (RFC 3339, local time). */
  time: string;
  size: number;
}

/** A deleted note or folder waiting in the trash. */
export interface TrashItem {
  id: string;
  original_path: string;
  /** False for items deleted before the app recorded where they came from. */
  known_path: boolean;
  deleted_at: string;
  /**
   * 'file': something the app didn't put there (listed, never restored as a note).
   * 'outside': a name the app wouldn't make, or a link (listed, no actions at all).
   */
  kind: 'note' | 'folder' | 'file' | 'outside';
  /** Bytes for a note or file, number of notes inside for a folder. */
  size: number;
}

/** Whether the notes folder can be used (`notes_folder` in the settings). */
export interface NotesFolderStatus {
  status: 'ok' | 'missing' | 'unreadable' | 'fallback';
  /** The folder in use. */
  path: string;
  /** With 'fallback': the configured folder that couldn't be used ('' if unknown). */
  configured?: string;
}

/** Voice chat settings (snake_case, as the server stores them). */
export interface VoiceSettings {
  engine: string;
  voice: string;
  speed: number;
  local_base: string;
  stt_model: string;
  tts_model: string;
  barge_in: boolean;
}

export interface AppSettings {
  provider: string;
  model: string;
  api_keys_masked: Record<string, string>;
  has_api_keys: Record<string, boolean>;
  notes_dir: string;
  system_prompt: string;
  presets: Record<string, string[]>;
  /** Per-provider base URLs. */
  provider_bases: Partial<Record<'ollama' | 'custom', string>>;
  /** Absolute path of settings.json (newer servers). */
  settings_file?: string;
  /** Providers whose key is marked free (newer servers). */
  free_keys?: Record<string, boolean>;
  /** Providers that support web search (newer servers). */
  web_search_providers?: string[];
  /** Full model ids (provider/model) that need a paid key (newer servers). */
  paid_only_models?: string[];
  /** Backup file name, sent once after the server reset a corrupt settings.json. */
  settings_reset_backup?: string;
  /** With `settings_reset_backup`: fields that use their default now (empty = whole file reset). */
  settings_reset_fields?: string[];
  /** Whether the notes folder can be used (newer servers). */
  notes_folder?: NotesFolderStatus;
  /** Voice chat settings (newer servers). */
  voice?: VoiceSettings;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  /** Error notice shown in the chat; never sent back to the AI. */
  isError?: boolean;
}

export interface TocItem {
  id: string;
  level: number;
  text: string;
  line: number;
}

export interface SearchMatch {
  path: string;
  name: string;
  /** 0 for an html page. */
  line: number;
  snippet: string;
  kind?: "md" | "html" | "pdf";
}

/** One `[[...]]` found by the server (`GET /api/notes/links`). */
export interface NoteLinkRef {
  /** Text before `|`, trimmed; may hold a folder path and a `#heading`. */
  target: string;
  line: number;
  snippet: string;
}

export interface NoteLinks {
  path: string;
  links: NoteLinkRef[];
}

export interface LibraryStats {
  total_notes: number;
  total_folders: number;
  total_chars: number;
  total_chars_no_spaces: number;
  total_words: number;
  total_footnotes: number;
}

export interface FollowUpSelection {
  text: string;
  prefix?: string;
  suffix?: string;
  /** Exact source offsets when known (editor selection or preview mapping). */
  start?: number;
  end?: number;
  /** markdown.slice(start, end) at capture time, to detect stale offsets. */
  sourceSlice?: string;
}

export type InsertMode = 'below_details' | 'below_callout' | 'footnote' | 'drop_spot';

export interface LocalText {
  ko: string;
  en: string;
}

/** An installed plugin, from GET /api/plugins. */
export interface InstalledPlugin {
  id: string;
  name: LocalText;
  version: string;
  enabled: boolean;
  kind: string;
  /** Entry module path inside the package (web plugins). */
  entry: string;
}

export interface PluginList {
  app_version: string;
  plugins: InstalledPlugin[];
}

/** An entry of the official plugin list, from POST /api/plugins/catalog. */
export interface CatalogPlugin {
  id: string;
  name: LocalText;
  description: LocalText;
  version: string;
  min_app_version: string;
  installed_version: string | null;
  update_available: boolean;
  compatible: boolean;
}
