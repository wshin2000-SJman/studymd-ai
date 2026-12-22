import { useEffect, useState } from 'react';

/** Settings › Extra features › links, backlinks & graph. Off by default; set when Settings is saved. */
const LINKS_FEATURE_KEY = 'studymd_links_feature';
const LINKS_FEATURE_EVENT = 'studymd-links-feature';

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function storage(): StorageLike | null {
  return (globalThis as { localStorage?: StorageLike }).localStorage ?? null;
}

export function getLinksFeature(): boolean {
  try {
    return storage()?.getItem(LINKS_FEATURE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setLinksFeature(on: boolean): void {
  try {
    storage()?.setItem(LINKS_FEATURE_KEY, on ? '1' : '0');
  } catch {
    // ignore storage errors
  }
  try {
    (globalThis as { window?: { dispatchEvent(e: Event): boolean } }).window?.dispatchEvent(new Event(LINKS_FEATURE_EVENT));
  } catch {
    // no window (tests)
  }
}

/** The switch, re-read whenever Settings saves it. */
export function useLinksFeature(): boolean {
  const [on, setOn] = useState(getLinksFeature);
  useEffect(() => {
    const sync = () => setOn(getLinksFeature());
    window.addEventListener(LINKS_FEATURE_EVENT, sync);
    return () => window.removeEventListener(LINKS_FEATURE_EVENT, sync);
  }, []);
  return on;
}
