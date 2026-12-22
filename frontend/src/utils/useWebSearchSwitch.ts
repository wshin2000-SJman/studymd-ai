import { useCallback, useEffect, useRef, useState } from 'react';
import { effectiveProvider, webSearchAutoOff, webSearchBlock, webSearchBlockMessage } from './aiAccess';
import type { AppSettings } from '../types';
import { t } from '../i18n/index.ts';
import { useLang } from '../i18n/useT.ts';

const WEB_SEARCH_KEY = 'studymd_web_search';
const WEB_SEARCH_EVENT = 'studymd-web-search';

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
  useLang(); // re-render (and re-translate the reason) when the language changes
  const block = webSearchBlock(settings, model);
  const blockReason = block === null ? null : webSearchBlockMessage(block);
  const lastToastedRef = useRef<string | null>(null);

  useEffect(() => {
    if (settingsLoaded && block === null) lastToastedRef.current = null;
    // De-dupe on the block code (+ provider id), never on the translated text.
    const blockKey = block === null ? null : block.code === 'unsupported' ? `unsupported:${effectiveProvider(model, settings.provider)}` : 'free';
    const { turnOff, toast } = webSearchAutoOff(on, blockKey, lastToastedRef.current, settingsLoaded);
    if (turnOff) {
      setOn(false);
      saveWebSearch(false);
    }
    if (toast && block !== null) {
      lastToastedRef.current = toast;
      onToast(webSearchBlockMessage(block));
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
      onToast(t().settingsNotLoadedYet);
      return;
    }
    if (blockReason !== null) {
      onToast(webSearchBlockMessage(block));
      return;
    }
    const next = !on;
    setOn(next);
    saveWebSearch(next);
  }, [blockReason, on, onToast, settingsLoaded]);

  return {
    on: settingsLoaded && on && blockReason === null,
    blockReason: settingsLoaded ? blockReason : null,
    unsupported: settingsLoaded && block !== null && block.code === 'unsupported',
    toggle,
  };
}
