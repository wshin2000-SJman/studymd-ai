import { useCallback, useEffect, useState } from 'react';
import { getNoteLinks } from '../api/client';
import type { NoteLinks } from '../types';

interface LinksState {
  data: NoteLinks[];
  truncated: boolean;
}

const EMPTY: LinksState = { data: [], truncated: false };

/**
 * Every note's [[links]], fetched only while `enabled`. Fetched again when `refreshKey` changes
 * (App: the note list and a tick after each save) or on `reload()` (popover / graph opened);
 * opening another note needs no fetch. A failed fetch keeps the last data.
 */
export function useNoteLinks(enabled: boolean, refreshKey: unknown): LinksState & { reload: () => void } {
  const [state, setState] = useState<LinksState>(EMPTY);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    if (!enabled) {
      setState(EMPTY);
      return;
    }
    const ac = new AbortController();
    getNoteLinks(ac.signal).then(
      (r) => {
        if (!ac.signal.aborted) setState({ data: r.notes, truncated: r.truncated });
      },
      () => undefined
    );
    return () => ac.abort();
  }, [enabled, refreshKey, tick]);
  return { ...state, reload };
}
