import { getLang } from '../i18n/index.ts';
import type {
  AppSettings,
  LibraryStats,
  NoteContent,
  NoteSummary,
  SearchMatch,
} from '../types';

// Cap on the unfinished SSE text, counted in UTF-16 chars (string length), not bytes.
const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
// Live model lists may need a 5 s DNS check plus the provider's 30 s list call.
const MODEL_LIST_TIMEOUT_MS = 45_000;
const SSE_IDLE_TIMEOUT_MS = 90_000;
// Rename/move and folder delete may move many files (and chat assets) on a slow disk.
const PATH_OP_TIMEOUT_MS = 60_000;

const TIMEOUT_MSG = '서버가 응답하지 않습니다. 잠시 뒤 다시 시도해 주세요.';
const HTTP_413_MSG = '파일이나 노트가 너무 큽니다.';
const HTTP_5XX_MSG = '서버 오류가 발생했습니다.';

const RELAUNCH_MESSAGE = '연결이 끊겼습니다. 앱 아이콘으로 다시 열어 주세요.';

/** Error from the local server, with the HTTP status (0 = no response). */
class ApiError extends Error {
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

async function fetchFreshSessionToken(): Promise<string> {
  if (!sessionTokenPromise) {
    sessionTokenPromise = fetch('/api/session')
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
  headers.set('X-MTL-Lang', getLang());
  let res = await fetch(path, { ...init, headers });

  // Auto-recover once on 401 (e.g., local backend restarted with a fresh session token)
  if (res.status === 401 && !init.signal?.aborted) {
    cachedSessionToken = null;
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
  if (res.status === 401) return RELAUNCH_MESSAGE;
  try {
    const data = await res.json();
    if (data && typeof data.detail === 'string' && data.detail) return data.detail;
  } catch {
    // not JSON (e.g. a plain-text rejection): fall through to a friendly message
  }
  if (res.status === 413) return HTTP_413_MSG;
  if (res.status >= 500) return HTTP_5XX_MSG;
  return `HTTP ${res.status}`;
}

async function handleJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    throw new ApiError(await errorDetail(res), res.status);
  }
  return res.json() as Promise<T>;
}

/**
 * Runs `run` with a signal that aborts on the caller's signal or after `ms`.
 * The whole call (token, request and body) is raced against the abort, so a
 * hung server cannot hang the UI. Timeout => ApiError(TIMEOUT_MSG, 0);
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
      reject(timedOut ? new ApiError(TIMEOUT_MSG, 0) : new DOMException('Aborted', 'AbortError'));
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
    if (timedOut) throw new ApiError(TIMEOUT_MSG, 0);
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
export async function listNotesInfo(): Promise<{ notes: NoteSummary[]; truncated: boolean }> {
  return withTimeout(undefined, REQUEST_TIMEOUT_MS, async (signal) => {
    const res = await apiFetch('/api/notes', { signal });
    const truncated = /^(1|true)$/i.test(res.headers.get('x-notes-truncated') || '');
    const notes = await handleJson<NoteSummary[]>(res);
    return { notes, truncated };
  });
}

export async function getLibraryStats(): Promise<LibraryStats> {
  return apiJson<LibraryStats>('/api/notes/stats');
}

export async function searchNotes(query: string): Promise<SearchMatch[]> {
  return apiJson<SearchMatch[]>(`/api/notes/search?q=${encodeURIComponent(query)}`);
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
  const encoded = encodeURIComponent(folderPath).replace(/%2F/g, '/');
  const qs = recursive ? '?recursive=true' : '';
  return apiJson<{ moved_to_trash?: boolean }>(`/api/notes/folders/${encoded}${qs}`, {
    method: 'DELETE',
  }, PATH_OP_TIMEOUT_MS);
}

export async function getNote(notePath: string, signal?: AbortSignal): Promise<NoteContent> {
  return apiJson<NoteContent>(
    `/api/notes/${encodeURIComponent(notePath).replace(/%2F/g, '/')}`,
    { signal }
  );
}

export async function createNote(name: string, content = ''): Promise<NoteContent> {
  return apiJson<NoteContent>('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, content }),
  });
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
  return apiJson<NoteContent>(
    `/api/notes/${encodeURIComponent(notePath).replace(/%2F/g, '/')}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
}

export async function renameNote(notePath: string, newName: string): Promise<NoteContent> {
  return apiJson<NoteContent>(
    `/api/notes/${encodeURIComponent(notePath).replace(/%2F/g, '/')}/rename`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ new_name: newName }),
    },
    PATH_OP_TIMEOUT_MS
  );
}

export async function deleteNote(notePath: string): Promise<{ moved_to_trash?: boolean }> {
  return apiJson<{ moved_to_trash?: boolean }>(
    `/api/notes/${encodeURIComponent(notePath).replace(/%2F/g, '/')}`,
    { method: 'DELETE' }
  );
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
}): Promise<AppSettings> {
  return apiJson<AppSettings>('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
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
    if (timedOut) fail(TIMEOUT_MSG);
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
      fail(typeof e.message === 'string' && e.message ? e.message : 'AI 응답 중 오류가 발생했습니다.');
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
      endEarly((err as Error).message || '서버에 연결할 수 없습니다.');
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
      fail('스트리밍 응답을 읽을 수 없습니다.');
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
        endEarly((err as Error).message || '스트리밍 연결 오류');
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
        fail('응답 스트림이 완료되기 전에 연결이 끊겼습니다.');
        return;
      }
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        fail('스트리밍 응답 버퍼 한도를 초과했습니다.');
        return;
      }
    }
  } catch (err) {
    // A callback threw. Report it once; if a final callback already ran, let it surface.
    if (finished) throw err;
    fail((err as Error)?.message || '스트리밍 처리 중 오류가 발생했습니다.');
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
