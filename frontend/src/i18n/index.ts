import { ko } from './ko.ts';
import { en } from './en.ts';

export type Lang = 'ko' | 'en';

const STORAGE_KEY = 'studymd_language';

export function detectLang(saved: string | null, navLang: string | undefined, existingUser = false): Lang {
  if (saved === 'ko' || saved === 'en') return saved;
  if (existingUser) return 'ko'; // upgraded from the Korean-only version: keep Korean
  if (!navLang) return 'ko';
  return navLang.toLowerCase().startsWith('ko') ? 'ko' : 'en';
}

function initialLang(): Lang {
  // Outside a browser (node tests) keep Korean, today's behavior.
  if (typeof window === 'undefined' || typeof document === 'undefined') return 'ko';
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
  let existingUser = false;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('studymd_') && k !== STORAGE_KEY) existingUser = true;
    }
  } catch {
    // ignore storage errors
  }
  const l = detectLang(saved, typeof navigator !== 'undefined' ? navigator.language : undefined, existingUser);
  if (existingUser && saved !== 'ko' && saved !== 'en') {
    try {
      localStorage.setItem(STORAGE_KEY, l);
    } catch {
      // ignore storage errors
    }
  }
  return l;
}

function applyDocLang(l: Lang): void {
  if (typeof document !== 'undefined') document.documentElement.lang = l;
}

let current: Lang = initialLang();
applyDocLang(current); // before first render, so no flash

const listeners = new Set<() => void>();

export function getLang(): Lang {
  return current;
}

export function setLang(l: Lang): void {
  if (l === current) return;
  current = l;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, l);
  } catch {
    // ignore storage errors
  }
  applyDocLang(l);
  listeners.forEach((fn) => fn());
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Locale for Intl / toLocale*String formatting. */
export function dateLocale(): string {
  return current === 'ko' ? 'ko-KR' : 'en-US';
}

export function t(): typeof ko {
  return current === 'en' ? en : ko;
}
