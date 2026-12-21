import { useCallback, useEffect, useRef, useState } from 'react';
import { FREE_BLOCK_MSG, webSearchAutoOff, webSearchBlockReason } from './aiAccess';
import type { AppSettings } from '../types';

export const WEB_SEARCH_KEY = 'studymd_web_search';
export const WEB_SEARCH_EVENT = 'studymd-web-search';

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
  // tell every other hook instance (chat / follow-up) to re-read
  window.dispatchEvent(new CustomEvent(WEB_SEARCH_EVENT));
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

  useEffect(() => {
    const reread = () => setOn(loadWebSearch());
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === WEB_SEARCH_KEY) reread();
    };
    window.addEventListener(WEB_SEARCH_EVENT, reread);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(WEB_SEARCH_EVENT, reread);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const toggle = useCallback(() => {
    if (!settingsLoaded) {
      onToast('설정을 아직 불러오지 못했습니다. 잠시 뒤 다시 눌러 주세요.');
      return;
    }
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
