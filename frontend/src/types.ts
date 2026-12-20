export interface NoteSummary {
  path: string;
  name: string;
  updated_at: string;
  size: number;
}

export interface NoteContent {
  path: string;
  name: string;
  content: string;
  updated_at: string;
}

export interface AppSettings {
  provider: string;
  model: string;
  api_keys_masked: Record<string, string>;
  has_api_keys: Record<string, boolean>;
  api_base: string;
  notes_dir: string;
  system_prompt: string;
  presets: Record<string, string[]>;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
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
  line: number;
  snippet: string;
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
}

export type InsertMode = 'below_details' | 'below_callout' | 'footnote';
