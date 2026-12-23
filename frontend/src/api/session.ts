/**
 * The API session token (SEC-L3, 2026-12-24 hardening).
 *
 * The app opens at `/?launch=<code>`. The code works once (and for 2 minutes): the page trades it
 * at `POST /api/session` for the API token, and the server also sets the cookie that lets `<img>`
 * and plugin `import()` load files. The token is kept in this tab's sessionStorage, so reloading
 * the page keeps working; the cookie alone never gives out the token. A tab without the token
 * (opened by hand at `/`) is sent to the server's "reopen the app from its icon" page.
 */

export const TOKEN_KEY = 'mtl_session_token';

export interface SessionEnv {
  /** This tab's sessionStorage, or null when there is none (tests, blocked storage). */
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  /** `location.search` / `location.href` of the page. */
  search: string;
  href: string;
  fetchFn: typeof fetch;
  /** Replaces the address without reloading (`history.replaceState`). */
  replaceUrl: (url: string) => void;
  /** Loads `url` (`location.replace`): a used or expired link then shows the server's page. */
  loadUrl: (url: string) => void;
  /**
   * Asked before leaving for the "reopen the app" page. True means the page must stay: the open
   * note has unsaved text, which the app has just kept and now shows a banner for.
   */
  keepOpen?: () => boolean;
}

/** Leaves for the server's "reopen the app" page, unless the app must keep this page open. */
function relaunch(env: SessionEnv): void {
  if (env.keepOpen?.()) return;
  env.loadUrl(RELAUNCH_PATH);
}

export function launchCodeFrom(search: string): string | null {
  const code = new URLSearchParams(search).get('launch');
  return code ? code : null;
}

/** `href` without the `launch` parameter (other parameters and the hash stay). */
export function withoutLaunch(href: string): string {
  const u = new URL(href);
  u.searchParams.delete('launch');
  return u.pathname + u.search + u.hash;
}

function stored(env: SessionEnv): string {
  try {
    return env.storage?.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

function store(env: SessionEnv, token: string): void {
  try {
    env.storage?.setItem(TOKEN_KEY, token);
  } catch {
    // Storage blocked: the token still lives in memory for this page.
  }
}

/** The server's "please reopen the app from its icon" page. */
export const RELAUNCH_PATH = '/relaunch';

async function exchange(env: SessionEnv, code: string): Promise<{ ok: boolean; token: string; status: number }> {
  try {
    const res = await env.fetchFn('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) return { ok: false, token: '', status: res.status };
    const data = (await res.json()) as { token?: string };
    return { ok: !!data.token, token: data.token || '', status: res.status };
  } catch {
    return { ok: false, token: '', status: 0 };
  }
}

/**
 * The token for this tab: from the launch code in the address (traded once, then removed from
 * the address), else from sessionStorage. Without either, the dev server (debug builds with
 * MTL_DEV=1) still answers `POST /api/session`; the real app answers 401 and this returns ''.
 */
export async function obtainToken(env: SessionEnv): Promise<string> {
  const code = launchCodeFrom(env.search);
  if (code) {
    const r = await exchange(env, code);
    if (r.ok) {
      store(env, r.token);
      env.replaceUrl(withoutLaunch(env.href));
      return r.token;
    }
    const kept = stored(env);
    if (kept) {
      // An old link left in the address of a tab that already has its token.
      env.replaceUrl(withoutLaunch(env.href));
      return kept;
    }
    if (r.status === 401) {
      // Used or expired, and nothing kept: load the link again so the server shows its
      // "already used or expired" page (the code is gone, so this cannot loop).
      env.loadUrl(env.href);
    } else {
      // Refused for another reason (403: origin) or no answer: the code may still be waiting,
      // so loading the link again could repeat this for two minutes. Ask to reopen instead.
      relaunch(env);
    }
    return '';
  }
  const kept = stored(env);
  if (kept) return kept;
  const r = await exchange(env, '');
  if (r.ok) {
    store(env, r.token);
  } else if (r.status === 401) {
    // A tab opened by hand at / (no link, nothing kept), or the app was restarted: show the
    // server's "reopen the app" page rather than an app that looks empty, unless unsaved
    // text keeps this page open (`keepOpen`).
    relaunch(env);
  }
  return r.token;
}

/** The kept token stopped working (the app was restarted): forget it. */
export function forgetToken(env: Pick<SessionEnv, 'storage'>): void {
  try {
    env.storage?.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

/** The real page's environment (null pieces under node tests). */
export function browserEnv(keepOpen?: () => boolean): SessionEnv {
  const w = typeof window !== 'undefined' ? window : undefined;
  let storage: SessionEnv['storage'] = null;
  try {
    storage = w?.sessionStorage ?? null;
  } catch {
    storage = null;
  }
  return {
    storage,
    search: w?.location?.search ?? '',
    href: w?.location?.href ?? 'http://localhost/',
    fetchFn: (...args) => fetch(...args),
    replaceUrl: (url) => {
      try {
        w?.history?.replaceState(w.history.state, '', url);
      } catch {
        // ignore
      }
    },
    loadUrl: (url) => w?.location?.replace(url),
    keepOpen,
  };
}
