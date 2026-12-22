import { useSyncExternalStore } from 'react';
import { getLang, subscribe, t, type Lang } from './index.ts';
import type { ko } from './ko.ts';

export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang);
}

export function useT(): typeof ko {
  useLang(); // called for its subscription: re-render when the language changes
  return t();
}
