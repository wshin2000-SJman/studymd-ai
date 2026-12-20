export type ThemeId = 'default-dark' | 'warm-dark' | 'everforest' | 'warm-paper';

export interface ThemeOption {
  id: ThemeId;
  label: string;
  description: string;
  swatches: [string, string, string, string]; // [bg, panel, text, accent]
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: 'warm-paper',
    label: '웜 페이퍼 (세피아)',
    description: '낮·밝은 실내 최고 추천 (종이책 톤)',
    swatches: ['#F5F1E8', '#EBE5D8', '#2E2B26', '#3B6E5C'],
  },
  {
    id: 'warm-dark',
    label: '웜 다크 (차콜)',
    description: '밤·어두운 방 추천 (따뜻한 저대비)',
    swatches: ['#1C1B19', '#242320', '#D8D3C8', '#B57B45'],
  },
  {
    id: 'everforest',
    label: '에버포레스트',
    description: '장시간 공부·코딩용 저채도 세이지 그린',
    swatches: ['#232A2E', '#2D353B', '#D3C6AA', '#7F9E64'],
  },
  {
    id: 'default-dark',
    label: '기본 다크',
    description: '선명한 슬레이트 & 인디고',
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
  return 'default-dark';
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
