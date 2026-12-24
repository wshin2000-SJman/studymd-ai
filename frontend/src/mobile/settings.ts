/** Phone reading settings. localStorage `studymd_*` keys are synced by ui-state. */

export const TEXT_SIZE_KEY = 'studymd_mobile_text_size';
export const LINE_SPACING_KEY = 'studymd_mobile_line_spacing';
export const KEEP_SCREEN_ON_KEY = 'studymd_mobile_keep_screen_on';
export const FORGOTTEN_CARD_KEY = 'studymd_mobile_forgotten_card';

export type TextSize = 's' | 'm' | 'l' | 'xl';
export type LineSpacing = '1.5' | '1.75' | '2';

export interface MobileSettings {
  textSize: TextSize;
  lineSpacing: LineSpacing;
  keepScreenOn: boolean;
  forgottenCard: boolean;
}

type Reader = Pick<Storage, 'getItem'>;

function read(storage: Reader | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function loadMobileSettings(storage: Reader | null = safeLocal()): MobileSettings {
  const size = read(storage, TEXT_SIZE_KEY);
  const spacing = read(storage, LINE_SPACING_KEY);
  const keep = read(storage, KEEP_SCREEN_ON_KEY);
  const card = read(storage, FORGOTTEN_CARD_KEY);
  return {
    textSize: size === 's' || size === 'm' || size === 'l' || size === 'xl' ? size : 'm',
    lineSpacing: spacing === '1.5' || spacing === '1.75' || spacing === '2' ? spacing : '1.75',
    keepScreenOn: keep === '1',
    forgottenCard: card !== '0',
  };
}

function safeLocal(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore storage errors
  }
}

export function setTextSize(v: TextSize): void {
  write(TEXT_SIZE_KEY, v);
}
export function setLineSpacing(v: LineSpacing): void {
  write(LINE_SPACING_KEY, v);
}
export function setKeepScreenOnSetting(on: boolean): void {
  write(KEEP_SCREEN_ON_KEY, on ? '1' : '0');
}
export function setForgottenCard(on: boolean): void {
  write(FORGOTTEN_CARD_KEY, on ? '1' : '0');
}
