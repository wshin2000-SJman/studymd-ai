import type { ko } from '../i18n/ko.ts';

type ThemeTextKey = Extract<keyof typeof ko, `theme${string}`>;

export type ThemeId = 'default-dark' | 'warm-dark' | 'everforest' | 'warm-paper';

interface ThemeOption {
  id: ThemeId;
  labelKey: ThemeTextKey;
  descKey: ThemeTextKey;
  swatches: [string, string, string, string]; // [bg, panel, text, accent]
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: 'warm-paper',
    labelKey: 'themeWarmPaperLabel',
    descKey: 'themeWarmPaperDesc',
    swatches: ['#F5F1E8', '#EBE5D8', '#2E2B26', '#3B6E5C'],
  },
  {
    id: 'warm-dark',
    labelKey: 'themeWarmDarkLabel',
    descKey: 'themeWarmDarkDesc',
    swatches: ['#1C1B19', '#242320', '#D8D3C8', '#B57B45'],
  },
  {
    id: 'everforest',
    labelKey: 'themeEverforestLabel',
    descKey: 'themeEverforestDesc',
    swatches: ['#232A2E', '#2D353B', '#D3C6AA', '#7F9E64'],
  },
  {
    id: 'default-dark',
    labelKey: 'themeDefaultDarkLabel',
    descKey: 'themeDefaultDarkDesc',
    swatches: ['#020617', '#0F172A', '#F1F5F9', '#4F46E5'],
  },
];

const THEME_STORAGE_KEY = 'studymd_theme';
const VALID_THEMES = new Set<string>(THEME_OPTIONS.map((t) => t.id));

export function getSavedTheme(): ThemeId {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved && VALID_THEMES.has(saved)) {
      return saved as ThemeId;
    }
  } catch {
    // ignore storage errors
  }
  return 'warm-paper';
}

export function applyTheme(theme: ThemeId, persist = true): void {
  document.documentElement.setAttribute('data-theme', theme);
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage errors
    }
  }
}

export function initTheme(): ThemeId {
  const theme = getSavedTheme();
  applyTheme(theme, false);
  return theme;
}

/** The phone app has one look: Warm Paper, the desktop default. It never stores a choice,
 *  so a theme picked on the desktop (synced through ui-state) is left as it was. */
export const PHONE_THEME: ThemeId = 'warm-paper';

export function applyPhoneTheme(
  root: Pick<Element, 'setAttribute'> = document.documentElement,
): void {
  root.setAttribute('data-theme', PHONE_THEME);
}

/** The Android shell says MTLAndroid in its user agent (MainActivity). There the first theme is
 *  the phone one, so a dark theme saved by an older version never shows while the page boots. */
export function firstThemeIsPhone(userAgent: string): boolean {
  return userAgent.includes('MTLAndroid');
}
