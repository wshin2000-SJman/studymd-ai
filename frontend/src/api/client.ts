import { getLang, t } from '../i18n/index.ts';
import type {
  AppSettings,
  CatalogPlugin,
  HistoryVersion,
  InstalledPlugin,
  LibraryStats,
  NoteContent,
  NoteLinks,
  NoteMeta,
  NoteSummary,
  NotesFolderStatus,
  PluginList,
  SearchMatch,
  TrashItem,
  VoiceSettings,
} from '../types';
import type { Draft, DraftMeta, DraftStore } from '../utils/drafts.ts';
import type { ClientLogEntry } from '../utils/clientLog.ts';
import type { UiEntry } from '../utils/uiState.ts';
import { browserEnv, forgetToken, obtainToken } from './session.ts';

// Cap on the unfinished SSE text, counted in UTF-16 chars (string length), not bytes.
const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
// Live model lists may need a 5 s DNS check plus the provider's 30 s list call.
const MODEL_LIST_TIMEOUT_MS = 45_000;
const SSE_IDLE_TIMEOUT_MS = 90_000;
// Rename/move and folder delete may move many files (and chat assets) on a slow disk.
const PATH_OP_TIMEOUT_MS = 60_000;
// The server has no limit on the whole package download (it fails only when no data arrives for 30 s),
// so wait long enough that a slow line does not show "failed" while the install still finishes.
const PLUGIN_INSTALL_TIMEOUT_MS = 600_000;


/** Error from the local server, with the HTTP status (0 = no response). */
class ApiError extends Error {
  status: number;
  /** The JSON error body, when there was one (e.g. `notes_folder` with a 503). */
  body?: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

export function getErrorStatus(err: unknown): number {
  return err instanceof ApiError ? err.status : 0;
}

/** The server's JSON error body, if any. */
export function getErrorBody(err: unknown): unknown {
  return err instanceof ApiError ? err.body : undefined;
}

/**
 * The server made a change but couldn't keep the replaced text as an earlier version
 * (`history_warning`). Reported once per session: the app shows one notice.
 */
let historyWarningHandler: (() => void) | null = null;
let historyWarningShown = false;

export function setHistoryWarningHandler(handler: (() => void) | null): void {
  historyWarningHandler = handler;
}

export function resetHistoryWarningForTest(): void {
  historyWarningShown = false;
}

function noteHistoryWarning<T>(answer: T): T {
  if ((answer as { history_warning?: unknown } | null)?.history_warning === true && !historyWarningShown) {
    historyWarningShown = true;
    historyWarningHandler?.();
  }
  return answer;
}

let cachedSessionToken: string | null = null;
let relaunchGuard: (() => boolean) | null = null;

/**
 * Asked before the page leaves for the "reopen the app" page (no working token). Return true to
 * stay (the app kept unsaved text and shows a banner).
 */
export function setRelaunchGuard(guard: (() => boolean) | null): void {
  relaunchGuard = guard;
}

function sessionEnv() {
  return browserEnv(() => relaunchGuard?.() ?? false);
}
let sessionTokenPromise: Promise<string> | null = null;

async function fetchFreshSessionToken(): Promise<string> {
  if (!sessionTokenPromise) {
    sessionTokenPromise = obtainToken(sessionEnv())
      .then((token) => {
        if (token) cachedSessionToken = token;
        return token;
      })
      .catch(() => '')
      .finally(() => {
        sessionTokenPromise = null;
      });
  }
  return sessionTokenPromise;
}

async function getSessionToken(): Promise<string> {
  if (cachedSessionToken) return cachedSessionToken;
  // From this tab's launch code (traded once) or its sessionStorage copy (`api/session.ts`).
  return fetchFreshSessionToken();
}

async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getSessionToken();
  const headers = new Headers(init.headers);
  if (token) {
    headers.set('X-StudyMD-Token', token);
  }
  headers.set('X-MTL-Lang', getLang());
  let res = await fetch(path, { ...init, headers });

  // Auto-recover once on 401 (e.g., local backend restarted with a fresh session token)
  if (res.status === 401 && !init.signal?.aborted) {
    cachedSessionToken = null;
    forgetToken(sessionEnv());
    const freshToken = await fetchFreshSessionToken();
    if (freshToken) {
      const retryHeaders = new Headers(init.headers);
      retryHeaders.set('X-StudyMD-Token', freshToken);
      retryHeaders.set('X-MTL-Lang', getLang());
      res = await fetch(path, { ...init, headers: retryHeaders });
    }
  }
  return res;
}

async function errorDetail(res: Response): Promise<string> {
  return (await errorInfo(res)).message;
}

async function errorInfo(res: Response): Promise<{ message: string; body?: unknown }> {
  if (res.status === 401) return { message: t().relaunchMsg };
  let body: unknown;
  try {
    body = await res.json();
    const detail = (body as { detail?: unknown } | null)?.detail;
    if (typeof detail === 'string' && detail) return { message: detail, body };
  } catch {
    // not JSON (e.g. a plain-text rejection): fall through to a friendly message
  }
  if (res.status === 413) return { message: t().http413Msg, body };
  if (res.status >= 500) return { message: t().http5xxMsg, body };
  return { message: `HTTP ${res.status}`, body };
}

async function handleJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const info = await errorInfo(res);
    throw new ApiError(info.message, res.status, info.body);
  }
  return res.json() as Promise<T>;
}

/**
 * Runs `run` with a signal that aborts on the caller's signal or after `ms`.
 * The whole call (token, request and body) is raced against the abort, so a
 * hung server cannot hang the UI. Timeout => ApiError(t().timeoutMsg, 0);
 * a caller abort => the usual AbortError.
 */
async function withTimeout<T>(
  callerSignal: AbortSignal | null | undefined,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort();
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  let removeAbortWait = () => {};
  const aborted = new Promise<never>((_, reject) => {
    const fail = () =>
      reject(timedOut ? new ApiError(t().timeoutMsg, 0) : new DOMException('Aborted', 'AbortError'));
    if (controller.signal.aborted) fail();
    else {
      controller.signal.addEventListener('abort', fail, { once: true });
      removeAbortWait = () => controller.signal.removeEventListener('abort', fail);
    }
  });
  aborted.catch(() => {});
  try {
    return await Promise.race([run(controller.signal), aborted]);
  } catch (err) {
    if (timedOut) throw new ApiError(t().timeoutMsg, 0);
    throw err;
  } finally {
    clearTimeout(timer);
    removeAbortWait();
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/** A JSON API call with the 30 s timeout. */
function apiJson<T>(path: string, init: RequestInit = {}, ms = REQUEST_TIMEOUT_MS): Promise<T> {
  return withTimeout(init.signal, ms, async (signal) =>
    handleJson<T>(await apiFetch(path, { ...init, signal }))
  );
}

/** Note list plus whether the server stopped early because there were too many notes. */
export async function listNotesInfo(
  opts: { kinds?: 'all' } = {}
): Promise<{ notes: NoteSummary[]; truncated: boolean }> {
  const qs = opts.kinds ? `?kinds=${opts.kinds}` : '';
  return withTimeout(undefined, REQUEST_TIMEOUT_MS, async (signal) => {
    const res = await apiFetch(`/api/notes${qs}`, { signal });
    const truncated = /^(1|true)$/i.test(res.headers.get('x-notes-truncated') || '');
    const notes = await handleJson<NoteSummary[]>(res);
    return { notes, truncated };
  });
}

export async function getLibraryStats(): Promise<LibraryStats> {
  return apiJson<LibraryStats>('/api/notes/stats');
}

/** Every note's `[[...]]` targets (only notes that have links). */
export async function getNoteLinks(signal?: AbortSignal): Promise<{ notes: NoteLinks[]; truncated: boolean }> {
  return apiJson<{ notes: NoteLinks[]; truncated: boolean }>('/api/notes/links', { signal });
}

export async function searchNotes(query: string, opts: { kinds?: 'all' } = {}): Promise<SearchMatch[]> {
  const kinds = opts.kinds ? `&kinds=${opts.kinds}` : '';
  return apiJson<SearchMatch[]>(`/api/notes/search?q=${encodeURIComponent(query)}${kinds}`);
}

/** What this server build can do (`mobile` is true only in the Android build). */
export interface Capabilities {
  mobile: boolean;
  pdf: boolean;
  ai: boolean;
  plugins: boolean;
  notes_dir?: string;
  notes_fallback?: boolean;
}

export async function getCapabilities(): Promise<Capabilities> {
  return apiJson<Capabilities>('/api/capabilities', { cache: 'no-store' });
}

/** Phone-local date, `YYYY-MM-DD` (the server never guesses the phone's time zone). */
export function localToday(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A short-lived address for showing an HTML file in an iframe. */
export async function getHtmlViewUrl(notePath: string): Promise<string> {
  const r = await apiJson<{ url: string }>(`/api/view/html?path=${encodeURIComponent(notePath)}`, {
    method: 'POST',
  });
  return r.url;
}

export interface ReviewItem {
  path: string;
  kind: 'md' | 'html' | 'pdf';
  days_since_last?: number;
  due?: string;
  step?: number;
}
export interface ReviewMissing {
  path: string;
  kind: 'md' | 'html' | 'pdf';
  missing_since: string;
}
export interface ReviewList {
  due: ReviewItem[];
  all: ReviewItem[];
  missing: ReviewMissing[];
}
export type ReviewRating = 'remember' | 'fuzzy' | 'know';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export async function getReview(today: string): Promise<ReviewList> {
  return apiJson<ReviewList>(`/api/review?today=${encodeURIComponent(today)}`, { cache: 'no-store' });
}

export async function addReview(
  notePath: string,
  today: string
): Promise<{ path: string; kind: string; added: boolean; due: string }> {
  return apiJson('/api/review/item', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ path: notePath, today }),
  });
}

export async function removeReview(notePath: string): Promise<{ removed: boolean }> {
  return apiJson(`/api/review/item?path=${encodeURIComponent(notePath)}`, { method: 'DELETE' });
}

export async function rateReview(
  notePath: string,
  rating: ReviewRating,
  today: string
): Promise<{ path: string; removed: boolean; step?: number; due?: string }> {
  return apiJson('/api/review/rate', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ path: notePath, rating, today }),
  });
}

export interface PositionEntry {
  opened: string;
  pos: number;
  page: number | null;
  missing_since: string | null;
}

export async function getPositions(today: string): Promise<Record<string, PositionEntry>> {
  return apiJson(`/api/positions?today=${encodeURIComponent(today)}`, { cache: 'no-store' });
}

export async function putPosition(p: { path: string; pos: number; page?: number | null; today: string }): Promise<void> {
  await apiJson<unknown>('/api/positions', { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(p) });
}

export async function uploadNoteAsset(
  file: File
): Promise<{ filename: string; url: string; markdown: string }> {
  const form = new FormData();
  form.append('file', file);
  return apiJson<{ filename: string; url: string; markdown: string }>('/api/notes/assets', {
    method: 'POST',
    body: form,
  });
}

export async function listFolders(): Promise<string[]> {
  return apiJson<string[]>('/api/notes/folders');
}

export async function createFolder(path: string): Promise<{ path: string; created: boolean }> {
  return apiJson<{ path: string; created: boolean }>('/api/notes/folders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
}

export async function deleteFolder(folderPath: string, recursive = false): Promise<{ moved_to_trash?: boolean }> {
  const qs = recursive ? '&recursive=true' : '';
  return apiJson<{ moved_to_trash?: boolean }>(`/api/notes/folders?path=${encodeURIComponent(folderPath)}${qs}`, {
    method: 'DELETE',
  }, PATH_OP_TIMEOUT_MS);
}

/** Chat history and UI preferences kept on the server (S-M4, `utils/uiState.ts`). */
export async function getUiState(): Promise<Record<string, UiEntry>> {
  const data = await apiJson<{ entries?: Record<string, UiEntry> }>('/api/ui-state', { cache: 'no-store' });
  return data.entries ?? {};
}

export async function putUiState(entries: Record<string, UiEntry>, keepalive = false): Promise<Record<string, UiEntry>> {
  const data = await apiJson<{ newer?: Record<string, UiEntry> }>('/api/ui-state', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
    keepalive,
  });
  return data.newer ?? {};
}

/**
 * The presence stream (S-M7, `utils/presence.ts`): stays open while this window is open, so the
 * server never stops for being idle while a window is there, even asleep.
 */
export function openPresence(signal: AbortSignal): Promise<Response> {
  return apiFetch('/api/presence', { signal, cache: 'no-store' });
}

/**
 * The API address of one note. The path goes in the query, never in the route, so a note or
 * folder named like a route (`Stats/`, `folders/`) or with `?`, `#`, `%` in it still works (S-M2).
 */
export function noteUrl(notePath: string): string {
  return `/api/note?path=${encodeURIComponent(notePath)}`;
}

export async function getNote(notePath: string, signal?: AbortSignal): Promise<NoteContent> {
  return apiJson<NoteContent>(
    noteUrl(notePath),
    { signal }
  );
}

/** Time, hash and read-only flag of a note, without its text (re-checking an open note). */
export async function getNoteMeta(notePath: string, signal?: AbortSignal): Promise<NoteMeta> {
  return apiJson<NoteMeta>(
    `${noteUrl(notePath)}&meta=1`,
    { signal }
  );
}

/**
 * Keeps `content` as an earlier version of the note at `notePath` (in `.history` inside the
 * notes folder), before the app throws that text away.
 */
export async function snapshotNote(notePath: string, content: string, rootId?: string): Promise<void> {
  await apiJson<{ saved: boolean }>('/api/history/snapshot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: notePath, content, ...(rootId ? { root_id: rootId } : {}) }),
  });
}

/**
 * Creates an empty folder at the configured notes folder path (the user confirmed it on the
 * missing-folder banner). The server never creates missing parents. Returns the new status.
 */
export async function recreateNotesFolder(): Promise<NotesFolderStatus> {
  const data = await apiJson<{ notes_folder: NotesFolderStatus }>('/api/notes-folder/recreate', {
    method: 'POST',
  });
  return data.notes_folder;
}

/** `rootId`: only create it in that notes folder (412 if the folder changed meanwhile). */
export async function createNote(name: string, content = '', rootId?: string): Promise<NoteContent> {
  return apiJson<NoteContent>('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, content, ...(rootId ? { root_id: rootId } : {}) }),
  });
}

export type SaveReason = 'plugin' | 'ai' | 'recover';

/**
 * Saves a note. `baseHash` (or, from older callers, `baseMtime`) is the version we
 * loaded/saved last: the server answers 409 if another program changed the file
 * since then (unless `force`; a forced save keeps the replaced text in `.history`).
 * `rootId` is the notes folder the note came from: 412 if that folder is no longer
 * the notes folder. A read-only file answers 403. A missing file answers 404
 * (saving never creates files).
 */
export async function saveNote(
  notePath: string,
  content: string,
  options: {
    baseMtime?: number;
    baseHash?: string;
    rootId?: string;
    force?: boolean;
    /** A plugin or AI write replacing the note: the server always keeps the old text first. */
    reason?: SaveReason;
  } = {}
): Promise<NoteContent> {
  const payload: {
    content: string;
    base_mtime?: number;
    base_hash?: string;
    root_id?: string;
    force?: boolean;
    reason?: SaveReason;
  } = { content };
  if (typeof options.baseMtime === 'number') payload.base_mtime = options.baseMtime;
  if (options.baseHash) payload.base_hash = options.baseHash;
  if (options.rootId) payload.root_id = options.rootId;
  if (options.force) payload.force = true;
  if (options.reason) payload.reason = options.reason;
  return noteHistoryWarning(await apiJson<NoteContent>(
    noteUrl(notePath),
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  ));
}

export async function renameNote(notePath: string, newName: string): Promise<NoteContent> {
  return noteHistoryWarning(await apiJson<NoteContent>(
    noteUrl(notePath),
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ new_name: newName }),
    },
    PATH_OP_TIMEOUT_MS
  ));
}

export async function deleteNote(notePath: string): Promise<{ moved_to_trash?: boolean }> {
  return noteHistoryWarning(await apiJson<{ moved_to_trash?: boolean }>(
    noteUrl(notePath),
    { method: 'DELETE' }
  ));
}

/** A kept unsaved text (`<data_dir>/drafts/` on the server, see utils/drafts.ts). */
type ServerDraft = { root_id: string; path: string; text: string; base_hash?: string | null; saved_at: number };
type ServerDraftMeta = Omit<ServerDraft, 'text'>;

function fromServerDraft<T extends ServerDraftMeta>(d: T): DraftMeta & Partial<Pick<Draft, 'text'>> {
  const out: DraftMeta & Partial<Pick<Draft, 'text'>> = { rootId: d.root_id, path: d.path, savedAt: d.saved_at };
  if (d.base_hash) out.baseHash = d.base_hash;
  if (typeof (d as { text?: unknown }).text === 'string') out.text = (d as { text?: string }).text;
  return out;
}

function draftBody(d: Draft): string {
  return JSON.stringify({
    root_id: d.rootId,
    path: d.path,
    text: d.text,
    saved_at: d.savedAt,
    ...(d.baseHash ? { base_hash: d.baseHash } : {}),
  });
}

function draftQuery(rootId: string, path: string): string {
  return `root_id=${encodeURIComponent(rootId)}&path=${encodeURIComponent(path)}`;
}

/** Kept unsaved texts of the notes folder in use (`root_id`), newest first, without text. */
export async function listDrafts(): Promise<{ rootId: string; drafts: DraftMeta[] }> {
  const data = await apiJson<{ root_id: string; drafts: ServerDraftMeta[] }>('/api/drafts');
  return { rootId: data.root_id, drafts: data.drafts.map((d) => fromServerDraft(d)) };
}

/** One kept unsaved text; null when there is none. */
export async function getDraft(rootId: string, path: string): Promise<Draft | null> {
  try {
    const d = await apiJson<ServerDraft>(`/api/drafts/item?${draftQuery(rootId, path)}`);
    return fromServerDraft(d) as Draft;
  } catch (err) {
    if (getErrorStatus(err) === 404) return null;
    throw err;
  }
}

export async function putDraft(d: Draft): Promise<void> {
  await apiJson<{ saved: boolean }>('/api/drafts', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: draftBody(d),
  });
}

/**
 * Deletes the kept text only when it is one of `textHashes` (SHA-256 hex of the text): another
 * window's newer text for the same note stays.
 */
export async function deleteDraft(rootId: string, path: string, textHashes: string[]): Promise<void> {
  if (textHashes.length === 0) return;
  const q = `${draftQuery(rootId, path)}&text_hash=${encodeURIComponent(textHashes.join(','))}`;
  await apiJson<{ deleted: boolean }>(`/api/drafts?${q}`, { method: 'DELETE' });
}

/** Browsers send at most 64 KB of keepalive bodies per page; stay under it. */
export const KEEPALIVE_MAX_BYTES = 60_000;

/**
 * The page is closing: sends the draft with a keepalive request that outlives the page.
 * Uses the session token already in memory (no time to fetch one). False when it can't be
 * sent (no token yet, or the text is too big for a keepalive request): the IndexedDB copy
 * must do then.
 */
export function putDraftKeepalive(d: Draft): boolean {
  if (!cachedSessionToken) return false;
  const body = draftBody(d);
  if (new TextEncoder().encode(body).length > KEEPALIVE_MAX_BYTES) return false;
  try {
    void fetch('/api/drafts', {
      method: 'PUT',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', 'X-StudyMD-Token': cachedSessionToken, 'X-MTL-Lang': getLang() },
      body,
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** The server copy of the draft journal. */
export const serverDraftStore: DraftStore = {
  put: putDraft,
  get: getDraft,
  remove: deleteDraft,
  async list(rootId) {
    const { rootId: active, drafts } = await listDrafts();
    return active === rootId ? drafts : [];
  },
};

/** The note's earlier versions, newest first. */
export async function listHistory(notePath: string): Promise<HistoryVersion[]> {
  const data = await apiJson<{ versions: HistoryVersion[] }>(`/api/history?path=${encodeURIComponent(notePath)}`);
  return data.versions;
}

/** One earlier version's text (with plain `\n` line breaks, like an opened note). */
export async function getHistoryVersion(notePath: string, id: string): Promise<{ id: string; content: string; size: number }> {
  return apiJson<{ id: string; content: string; size: number }>(
    `/api/history/version?path=${encodeURIComponent(notePath)}&id=${encodeURIComponent(id)}`
  );
}

/**
 * Puts an earlier version back. The server keeps the current text as an earlier version first.
 * `baseHash`: the note as this window last saw it (409 if it changed since).
 */
export async function restoreHistoryVersion(
  notePath: string,
  id: string,
  options: { baseHash?: string; rootId?: string } = {}
): Promise<NoteContent> {
  return apiJson<NoteContent>('/api/history/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: notePath,
      id,
      ...(options.baseHash ? { base_hash: options.baseHash } : {}),
      ...(options.rootId ? { root_id: options.rootId } : {}),
    }),
  });
}

export async function listTrash(): Promise<TrashItem[]> {
  const data = await apiJson<{ items: TrashItem[] }>('/api/trash');
  return data.items;
}

/** Restores to the original path, or to "<name> (restored n)" when that is taken. */
export interface TrashRestored {
  path: string;
  kind: 'note' | 'folder';
  renamed: boolean;
  /** What came back (older servers leave it out: a note or a folder, as `kind` says). */
  file_kind?: 'md' | 'html' | 'pdf' | 'folder';
}

export async function restoreTrashItem(id: string): Promise<TrashRestored> {
  return apiJson<TrashRestored>('/api/trash/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  }, PATH_OP_TIMEOUT_MS);
}

/** Deletes one trash item for good (the user confirmed). */
export async function deleteTrashItem(id: string): Promise<void> {
  await apiJson<{ deleted: boolean }>('/api/trash/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  }, PATH_OP_TIMEOUT_MS);
}

/** "Empty trash": deletes for good exactly the listed items the user saw and confirmed. */
export async function emptyTrash(ids: string[]): Promise<void> {
  await apiJson<{ removed: number }>('/api/trash/empty', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  }, PATH_OP_TIMEOUT_MS);
}

export async function getSettings(): Promise<AppSettings> {
  return apiJson<AppSettings>('/api/settings');
}

export async function updateSettings(payload: {
  provider?: string;
  model?: string;
  api_keys?: Record<string, string>;
  provider_bases?: Record<string, string>;
  notes_dir?: string;
  system_prompt?: string;
  free_keys?: Record<string, boolean>;
  voice?: VoiceSettings;
}): Promise<AppSettings> {
  return apiJson<AppSettings>('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/** Longer than the server's 60 s upstream timeout (audio.rs UPSTREAM_TIMEOUT), so its own message reaches the user. */
export const AUDIO_TIMEOUT_MS = 70_000;

/** Speech to text: a WAV recording in, the recognised text out. */
export async function transcribeAudio(wav: Blob, signal?: AbortSignal): Promise<string> {
  const data = await apiJson<{ text?: string }>(
    '/api/audio/transcribe',
    { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav, signal },
    AUDIO_TIMEOUT_MS
  );
  return typeof data.text === 'string' ? data.text : '';
}

/** Text to speech: the audio bytes (audio/mpeg or audio/wav). */
export async function speakText(text: string, signal?: AbortSignal): Promise<Blob> {
  return withTimeout(signal, AUDIO_TIMEOUT_MS, async (sig) => {
    const res = await apiFetch('/api/audio/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: sig,
    });
    if (!res.ok) throw new ApiError(await errorDetail(res), res.status);
    return res.blob();
  });
}

export async function fetchLiveModels(payload: {
  provider: string;
  api_key?: string;
  api_base?: string;
}): Promise<{ provider: string; models: string[] }> {
  return apiJson<{ provider: string; models: string[] }>('/api/models/fetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }, MODEL_LIST_TIMEOUT_MS);
}

/**
 * Splits an SSE text buffer into complete frames (blank-line separated,
 * CRLF/CR normalised) and parses each frame's `data:` lines as JSON.
 * Comments (`: keepalive`) and malformed JSON are skipped. `rest` is the
 * unfinished tail to prepend to the next chunk.
 */
export function parseSseFrames(buffer: string): { events: unknown[]; rest: string } {
  // A trailing CR may be the first half of a CRLF split across chunks: keep it raw.
  const trailingCr = buffer.endsWith('\r');
  const text = (trailingCr ? buffer.slice(0, -1) : buffer).replace(/\r\n?/g, '\n');
  const frames = text.split('\n\n');
  const rest = (frames.pop() ?? '') + (trailingCr ? '\r' : '');
  const events: unknown[] = [];
  for (const frame of frames) {
    const data: string[] = [];
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue; // comments, event:, id:, blank
      data.push(line.slice(line.startsWith('data: ') ? 6 : 5));
    }
    const json = data.join('\n').trim();
    if (!json) continue;
    try {
      events.push(JSON.parse(json));
    } catch {
      // malformed frame: skip
    }
  }
  return { events, rest };
}

type StreamCallbacks = {
  onDelta: (chunk: string) => void;
  onDone: () => void;
  onError: (err: string) => void;
  onStatus?: (msg: string) => void;
};

/**
 * Posts to an SSE endpoint and feeds the events to the callbacks. Exactly one of
 * onDone/onError is called: a user abort ends with onDone (not an error);
 * 90 s without any byte (keep-alives included) ends with onError(TIMEOUT_MSG).
 */
async function streamSse(
  path: string,
  body: unknown,
  cb: StreamCallbacks,
  callerSignal?: AbortSignal
): Promise<void> {
  const controller = new AbortController();
  let timedOut = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    controller.abort();
    reader?.cancel().catch(() => {});
  };
  const armIdleTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, SSE_IDLE_TIMEOUT_MS);
  };
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener('abort', stop, { once: true });

  let finished = false;
  const finish = (fn: () => void) => {
    if (finished) return;
    finished = true;
    fn();
  };
  const fail = (msg: string) => finish(() => cb.onError(msg));
  const complete = () => finish(() => cb.onDone());
  // After the stream stopped early, decide between user abort, timeout and a real error.
  const endEarly = (msg: string) => {
    if (timedOut) fail(t().timeoutMsg);
    else if (controller.signal.aborted) complete();
    else fail(msg);
  };

  /** Handles one event; returns true when the stream is over. */
  const dispatch = (evt: unknown): boolean => {
    if (!evt || typeof evt !== 'object') return false;
    const e = evt as { type?: unknown; content?: unknown; message?: unknown };
    if (e.type === 'delta' && typeof e.content === 'string') {
      cb.onDelta(e.content);
    } else if (e.type === 'status' && typeof e.message === 'string') {
      cb.onStatus?.(e.message);
    } else if (e.type === 'error') {
      fail(typeof e.message === 'string' && e.message ? e.message : t().aiResponseError);
      return true;
    } else if (e.type === 'done') {
      complete();
      return true;
    }
    return false; // unknown type: ignore
  };

  armIdleTimer();
  try {
    let res: Response;
    try {
      res = await withTimeout(controller.signal, SSE_IDLE_TIMEOUT_MS, (signal) =>
        apiFetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        })
      );
    } catch (err) {
      endEarly((err as Error).message || t().serverUnreachable);
      return;
    }
    if (!res.ok) {
      const detail = await errorDetail(res);
      // Aborted (user or idle timeout) while reading the error body: route like any abort.
      if (controller.signal.aborted) endEarly(detail);
      else fail(detail);
      return;
    }
    reader = res.body?.getReader() ?? null;
    if (!reader) {
      fail(t().streamUnreadable);
      return;
    }
    if (controller.signal.aborted) {
      endEarly('');
      return;
    }
    armIdleTimer();

    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        endEarly((err as Error).message || t().streamConnError);
        return;
      }
      if (controller.signal.aborted) {
        endEarly('');
        return;
      }
      armIdleTimer();
      const eof = chunk.done;
      buffer += eof ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      // At EOF, a final frame without its blank line still counts.
      const { events, rest } = parseSseFrames(eof ? buffer + '\n\n' : buffer);
      buffer = rest;
      // Callbacks run outside any parse try/catch: a throwing callback is reported below.
      for (const evt of events) {
        if (dispatch(evt)) return;
      }
      if (eof) {
        fail(t().streamDropped);
        return;
      }
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        fail(t().streamBufferExceeded);
        return;
      }
    }
  } catch (err) {
    // A callback threw. Report it once; if a final callback already ran, let it surface.
    if (finished) throw err;
    fail((err as Error)?.message || t().streamProcessError);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', stop);
    reader?.cancel().catch(() => {});
  }
}

export async function streamChat(
  params: {
    messages: { role: 'user' | 'assistant'; content: string }[];
    note_title?: string;
    note_context?: string;
    model?: string;
    web_search?: boolean;
    /** 'voice' = short spoken-style answers. */
    style?: 'voice';
  },
  callbacks: StreamCallbacks,
  signal?: AbortSignal
): Promise<void> {
  return streamSse('/api/chat/stream', params, callbacks, signal);
}

export async function streamFollowUp(
  params: {
    selected_text: string;
    surrounding_context: string;
    question: string;
    note_title?: string;
    insert_mode: 'below' | 'footnote';
    model?: string;
    web_search?: boolean;
  },
  callbacks: StreamCallbacks,
  signal?: AbortSignal
): Promise<void> {
  return streamSse('/api/chat/followup/stream', params, callbacks, signal);
}

// --- plugins ---

function jsonInit(method: string, body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export async function listPlugins(): Promise<PluginList> {
  return apiJson<PluginList>('/api/plugins');
}

/** The official plugin list (asks GitHub; only when the user presses the button). */
export async function getPluginCatalog(): Promise<CatalogPlugin[]> {
  const res = await apiJson<{ plugins: CatalogPlugin[] }>('/api/plugins/catalog', { method: 'POST' });
  return res.plugins;
}

export async function installPlugin(id: string): Promise<InstalledPlugin> {
  return apiJson<InstalledPlugin>('/api/plugins/install', jsonInit('POST', { id }), PLUGIN_INSTALL_TIMEOUT_MS);
}

export async function setPluginEnabled(id: string, enabled: boolean): Promise<void> {
  await apiJson(`/api/plugins/${encodeURIComponent(id)}/enabled`, jsonInit('POST', { enabled }));
}

export async function removePlugin(id: string): Promise<void> {
  await apiJson(`/api/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function getPluginConfig(id: string): Promise<unknown> {
  return apiJson<unknown>(`/api/plugins/${encodeURIComponent(id)}/config`);
}

export async function setPluginConfig(id: string, value: unknown): Promise<void> {
  await apiJson(`/api/plugins/${encodeURIComponent(id)}/config`, jsonInit('PUT', value));
}

/** One line for the app's log file (fire-and-forget: a failed send is dropped quietly). */
export function postClientLog(entry: ClientLogEntry): void {
  void withTimeout(undefined, 10_000, (signal) =>
    apiFetch('/api/client-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
      signal,
    })
  ).catch(() => {});
}

/** The text behind "Copy diagnostic info" (version, OS, paths, plugins, last log lines). */
export async function getDiagnostics(): Promise<{ text: string; log_dir: string }> {
  return apiJson<{ text: string; log_dir: string }>('/api/diagnostics');
}

export interface SyncSummary {
  uploaded: number;
  downloaded: number;
  conflicts: number;
  trashed_local: number;
  trashed_remote: number;
  skipped: number;
  unchanged?: boolean;
  last_sync_at: string;
  /** Paths left alone: another file has the same name apart from case or Hangul composition. */
  name_clashes?: string[];
  /** The pass ignored the old sync record (folder changed or one side empty) and deleted nothing. */
  fresh_start?: boolean;
  /** Files that could not be synced this time (tried again next time). */
  failed?: number;
  /** Up to 50 of those files. */
  failed_paths?: string[];
}

export interface SyncStatus {
  configured: boolean;
  connected: boolean;
  syncing: boolean;
  account_email: string | null;
  folder_name: string;
  last_sync_at: string | null;
  last_error: string | null;
  last_summary: SyncSummary | null;
  /** Google no longer accepts the saved sign-in: show "Connect again". */
  reconnect_needed?: boolean;
}

export async function getSyncStatus(): Promise<SyncStatus> {
  return apiJson<SyncStatus>('/api/sync/status');
}

export async function startGoogleDriveOAuth(): Promise<{ auth_url: string }> {
  return apiJson<{ auth_url: string }>('/api/sync/oauth/start', { method: 'POST' });
}

export async function triggerSyncNow(reason?: 'poll'): Promise<{ ok: boolean; summary: SyncSummary }> {
  const path = reason ? `/api/sync/now?reason=${encodeURIComponent(reason)}` : '/api/sync/now';
  // The server limits every Drive request itself (1 min, 5 min per file); a first sync of a big
  // library can take a while, so the window waits longer than an ordinary request.
  return apiJson<{ ok: boolean; summary: SyncSummary }>(path, { method: 'POST' }, 600_000);
}

export async function disconnectGoogleDrive(): Promise<void> {
  await apiJson('/api/sync/disconnect', { method: 'POST' });
}
