import type {
  AppSettings,
  LibraryStats,
  NoteContent,
  NoteSummary,
  SearchMatch,
} from '../types';

const API_BASE_STORAGE_KEY = 'studymd_api_base_url';
const MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024;

const RELAUNCH_MESSAGE = '연결이 끊겼습니다. 앱 아이콘으로 다시 열어 주세요.';

/** Error from the local server, with the HTTP status (0 = no response). */
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function getErrorStatus(err: unknown): number {
  return err instanceof ApiError ? err.status : 0;
}

let cachedSessionToken: string | null = null;
let sessionTokenPromise: Promise<string> | null = null;

function isValidApiBaseUrl(url: string): boolean {
  if (!url) return true;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function getApiBaseUrl(): string {
  const saved = localStorage.getItem(API_BASE_STORAGE_KEY);
  const cleaned = saved ? saved.trim().replace(/\/+$/, '') : '';
  if (cleaned && !isValidApiBaseUrl(cleaned)) {
    localStorage.removeItem(API_BASE_STORAGE_KEY);
    return '';
  }
  return cleaned;
}

export function setApiBaseUrl(url: string): void {
  const cleaned = url.trim().replace(/\/+$/, '');
  if (!cleaned) {
    localStorage.removeItem(API_BASE_STORAGE_KEY);
    return;
  }
  if (!isValidApiBaseUrl(cleaned)) {
    throw new Error(
      '원격 백엔드 주소는 https:// 만 허용됩니다 (http://는 localhost/127.0.0.1만 허용).'
    );
  }
  localStorage.setItem(API_BASE_STORAGE_KEY, cleaned);
}

function apiUrl(path: string): string {
  const base = getApiBaseUrl();
  return `${base}${path}`;
}

async function fetchFreshSessionToken(): Promise<string> {
  if (!sessionTokenPromise) {
    sessionTokenPromise = fetch(apiUrl('/api/session'))
      .then((res) => (res.ok ? res.json() : { token: '' }))
      .then((data: { token?: string }) => {
        const token = data.token || '';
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
  // The server hands the token out only to the browser holding its HttpOnly launch cookie.
  return fetchFreshSessionToken();
}

async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getSessionToken();
  const headers = new Headers(init.headers);
  if (token) {
    headers.set('X-StudyMD-Token', token);
  }
  let res = await fetch(apiUrl(path), { ...init, headers });

  // Auto-recover once on 401 (e.g., local backend restarted with a fresh session token)
  if (res.status === 401 && !init.signal?.aborted) {
    cachedSessionToken = null;
    const freshToken = await fetchFreshSessionToken();
    if (freshToken) {
      const retryHeaders = new Headers(init.headers);
      retryHeaders.set('X-StudyMD-Token', freshToken);
      res = await fetch(apiUrl(path), { ...init, headers: retryHeaders });
    }
  }
  return res;
}

async function errorDetail(res: Response): Promise<string> {
  if (res.status === 401) return RELAUNCH_MESSAGE;
  let detail = `HTTP ${res.status}`;
  try {
    const data = await res.json();
    const raw = data.detail ?? data.message;
    if (typeof raw === 'string' && raw) detail = raw;
    else if (Array.isArray(raw) && raw[0]?.msg) detail = String(raw[0].msg);
  } catch {
    // ignore json parse error
  }
  return detail;
}

async function handleJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    throw new ApiError(await errorDetail(res), res.status);
  }
  return res.json() as Promise<T>;
}

/**
 * Note list plus whether the server stopped early because there were too many
 * notes. Accepts both the plain array (older servers) and `{ notes, truncated }`.
 */
export async function listNotesInfo(): Promise<{ notes: NoteSummary[]; truncated: boolean }> {
  const res = await apiFetch('/api/notes');
  const headerFlag = /^(1|true)$/i.test(
    res.headers.get('x-notes-truncated') || res.headers.get('x-truncated') || ''
  );
  const data = await handleJson<NoteSummary[] | { notes?: NoteSummary[]; truncated?: boolean }>(res);
  if (Array.isArray(data)) return { notes: data, truncated: headerFlag };
  return { notes: Array.isArray(data.notes) ? data.notes : [], truncated: Boolean(data.truncated) || headerFlag };
}

export async function listNotes(): Promise<NoteSummary[]> {
  return (await listNotesInfo()).notes;
}

export async function getLibraryStats(): Promise<LibraryStats> {
  const res = await apiFetch('/api/notes/stats');
  return handleJson<LibraryStats>(res);
}

export async function searchNotes(query: string): Promise<SearchMatch[]> {
  const res = await apiFetch(`/api/notes/search?q=${encodeURIComponent(query)}`);
  return handleJson<SearchMatch[]>(res);
}

export async function uploadNoteAsset(
  file: File
): Promise<{ filename: string; url: string; markdown: string }> {
  const form = new FormData();
  form.append('file', file);
  const res = await apiFetch('/api/notes/assets', {
    method: 'POST',
    body: form,
  });
  return handleJson<{ filename: string; url: string; markdown: string }>(res);
}

export async function listFolders(): Promise<string[]> {
  const res = await apiFetch('/api/notes/folders');
  return handleJson<string[]>(res);
}

export async function createFolder(path: string): Promise<{ path: string; created: boolean }> {
  const res = await apiFetch('/api/notes/folders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  return handleJson<{ path: string; created: boolean }>(res);
}

export async function deleteFolder(folderPath: string, recursive = false): Promise<{ moved_to_trash?: boolean }> {
  const encoded = encodeURIComponent(folderPath).replace(/%2F/g, '/');
  const qs = recursive ? '?recursive=true' : '';
  const res = await apiFetch(`/api/notes/folders/${encoded}${qs}`, {
    method: 'DELETE',
  });
  return handleJson<{ moved_to_trash?: boolean }>(res);
}

export async function getNote(notePath: string, signal?: AbortSignal): Promise<NoteContent> {
  const res = await apiFetch(
    `/api/notes/${encodeURIComponent(notePath).replace(/%2F/g, '/')}`,
    { signal }
  );
  return handleJson<NoteContent>(res);
}

export async function createNote(name: string, content = ''): Promise<NoteContent> {
  const res = await apiFetch('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, content }),
  });
  return handleJson<NoteContent>(res);
}

/**
 * Saves a note. `baseMtime` is the file time we loaded/saved last: the server
 * answers 409 if another program changed the file since then (unless `force`).
 * A missing file answers 404 (saving never creates files).
 */
export async function saveNote(
  notePath: string,
  content: string,
  options: { baseMtime?: number; force?: boolean } = {}
): Promise<NoteContent> {
  const payload: { content: string; base_mtime?: number; force?: boolean } = { content };
  if (typeof options.baseMtime === 'number') payload.base_mtime = options.baseMtime;
  if (options.force) payload.force = true;
  const res = await apiFetch(
    `/api/notes/${encodeURIComponent(notePath).replace(/%2F/g, '/')}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  return handleJson<NoteContent>(res);
}

export async function renameNote(notePath: string, newName: string): Promise<NoteContent> {
  const res = await apiFetch(
    `/api/notes/${encodeURIComponent(notePath).replace(/%2F/g, '/')}/rename`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ new_name: newName }),
    }
  );
  return handleJson<NoteContent>(res);
}

export async function deleteNote(notePath: string): Promise<{ moved_to_trash?: boolean }> {
  const res = await apiFetch(
    `/api/notes/${encodeURIComponent(notePath).replace(/%2F/g, '/')}`,
    { method: 'DELETE' }
  );
  return handleJson<{ moved_to_trash?: boolean }>(res);
}

export async function getSettings(): Promise<AppSettings> {
  const res = await apiFetch('/api/settings');
  return handleJson<AppSettings>(res);
}

export async function updateSettings(payload: {
  provider?: string;
  model?: string;
  api_keys?: Record<string, string>;
  api_base?: string;
  provider_bases?: Record<string, string>;
  notes_dir?: string;
  system_prompt?: string;
}): Promise<AppSettings> {
  const res = await apiFetch('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return handleJson<AppSettings>(res);
}

export async function fetchLiveModels(payload: {
  provider: string;
  api_key?: string;
  api_base?: string;
}): Promise<{ provider: string; models: string[] }> {
  const res = await apiFetch('/api/models/fetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return handleJson<{ provider: string; models: string[] }>(res);
}

async function consumeSseStream(
  res: Response,
  onDelta: (chunk: string) => void,
  onDone: () => void,
  onError: (err: string) => void
): Promise<void> {
  if (!res.ok) {
    onError(await errorDetail(res));
    return;
  }

  const reader = res.body?.getReader();
  if (!reader) {
    onError('스트리밍 응답을 읽을 수 없습니다.');
    return;
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let receivedDone = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        await reader.cancel();
        onError('스트리밍 응답 버퍼 한도를 초과했습니다.');
        return;
      }

      const parts = buffer.split('\n\n');
      buffer = parts.pop() || '';

      for (const part of parts) {
        const line = part.trim();
        if (!line.startsWith('data:')) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;
        try {
          const evt = JSON.parse(jsonStr);
          if (evt.type === 'delta' && typeof evt.content === 'string') {
            onDelta(evt.content);
          } else if (evt.type === 'error') {
            onError(evt.message || 'AI 응답 중 오류가 발생했습니다.');
            return;
          } else if (evt.type === 'done') {
            receivedDone = true;
            onDone();
            return;
          }
        } catch {
          // ignore malformed SSE chunk
        }
      }
    }
    if (!receivedDone) {
      onError('응답 스트림이 완료되기 전에 연결이 끊겼습니다.');
      return;
    }
    onDone();
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      onDone();
      return;
    }
    onError((err as Error).message || '스트리밍 연결 오류');
  }
}

export async function streamChat(
  params: {
    messages: { role: 'user' | 'assistant'; content: string }[];
    note_title?: string;
    note_context?: string;
    model?: string;
  },
  callbacks: {
    onDelta: (chunk: string) => void;
    onDone: () => void;
    onError: (err: string) => void;
  },
  signal?: AbortSignal
): Promise<void> {
  try {
    const res = await apiFetch('/api/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });
    await consumeSseStream(res, callbacks.onDelta, callbacks.onDone, callbacks.onError);
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      callbacks.onDone();
      return;
    }
    callbacks.onError((err as Error).message || '서버에 연결할 수 없습니다.');
  }
}

export async function streamFollowUp(
  params: {
    selected_text: string;
    surrounding_context: string;
    question: string;
    note_title?: string;
    insert_mode: 'below' | 'footnote';
    model?: string;
  },
  callbacks: {
    onDelta: (chunk: string) => void;
    onDone: () => void;
    onError: (err: string) => void;
  },
  signal?: AbortSignal
): Promise<void> {
  try {
    const res = await apiFetch('/api/chat/followup/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });
    await consumeSseStream(res, callbacks.onDelta, callbacks.onDone, callbacks.onError);
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      callbacks.onDone();
      return;
    }
    callbacks.onError((err as Error).message || '서버에 연결할 수 없습니다.');
  }
}
