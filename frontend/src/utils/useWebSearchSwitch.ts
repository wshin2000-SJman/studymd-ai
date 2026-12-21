import { useCallback, useEffect, useRef, useState } from 'react';
import { FREE_BLOCK_MSG, webSearchAutoOff, webSearchBlockReason } from './aiAccess';
import type { AppSettings } from '../types';

export const WEB_SEARCH_KEY = 'studymd_web_search';

function loadWebSearch(): boolean {
  try {
    return localStorage.getItem(WEB_SEARCH_KEY) === '1';
  } catch {
    return false;
  }
}

function saveWebSearch(on: boolean): void {
  try {
    localStorage.setItem(WEB_SEARCH_KEY, on ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

/** Web-search switch shared by chat and follow-up. Off by default; turns itself off when blocked. */
export function useWebSearchSwitch(
  settings: AppSettings,
  model: string,
  onToast: (msg: string) => void,
  settingsLoaded: boolean
) {
  const [on, setOn] = useState(loadWebSearch);
  const blockReason = webSearchBlockReason(settings, model);
  const lastToastedRef = useRef<string | null>(null);

  useEffect(() => {
    if (settingsLoaded && blockReason === null) lastToastedRef.current = null;
    const { turnOff, toast } = webSearchAutoOff(on, blockReason, lastToastedRef.current, settingsLoaded);
    if (turnOff) {
      setOn(false);
      saveWebSearch(false);
    }
    if (toast) {
      lastToastedRef.current = toast;
      onToast(toast);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, model, settingsLoaded]);

  const toggle = useCallback(() => {
    if (!settingsLoaded) return;
    if (blockReason !== null) {
      onToast(blockReason);
      return;
    }
    const next = !on;
    setOn(next);
    saveWebSearch(next);
  }, [blockReason, on, onToast, settingsLoaded]);

  return {
    on: settingsLoaded && on && blockReason === null,
    blockReason: settingsLoaded ? blockReason : null,
    unsupported: settingsLoaded && blockReason !== null && blockReason !== FREE_BLOCK_MSG,
    toggle,
  };
}
