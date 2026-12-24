import { useEffect, useRef, useState } from 'react';
import { latestGate } from './latest.ts';
import { useT } from '../i18n/useT.ts';
import { getErrorStatus, searchNotes } from '../api/client.ts';
import type { SearchMatch } from '../types.ts';
import type { Screen } from './nav.ts';
import { kindOf } from './FileRow.tsx';
import NotesFolderBanner, { folderErrorMessage } from './NotesFolderBanner.tsx';

export default function SearchScreen({ go }: { go: (s: Screen) => void }) {
  const m = useT();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchMatch[] | null>(null);
  const [error, setError] = useState<{ text: string; banner: boolean } | null>(null);
  const gate = useRef(latestGate());

  useEffect(() => {
    const query = q.trim();
    if (!query) {
      gate.current.cancel();
      setHits(null);
      setError(null);
      return;
    }
    const mine = gate.current.next();
    const timer = window.setTimeout(async () => {
      try {
        const r = await searchNotes(query, { kinds: 'all' });
        if (!gate.current.isCurrent(mine)) return;
        setError(null);
        setHits(r);
      } catch (err) {
        if (!gate.current.isCurrent(mine)) return;
        const banner = getErrorStatus(err) === 503 ? folderErrorMessage(err) : null;
        setError({ text: banner ?? m.mobileLoadFailed((err as Error).message), banner: banner !== null });
      }
    }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  return (
    <div>
      <input
        type="search"
        className="mtl-search mtl-search--input"
        autoFocus
        value={q}
        placeholder={m.mobileSearchPlaceholder}
        onChange={(e) => setQ(e.target.value)}
        data-testid="search-input"
      />
      {error ? error.banner ? <NotesFolderBanner text={error.text} /> : <p>{error.text}</p> : null}
      {hits && hits.length === 0 ? <p>{m.mobileSearchNoResult}</p> : null}
      <ul className="mtl-list" data-testid="search-results">
        {(hits ?? []).map((h, i) => (
          <li key={`${h.path}:${h.line}:${i}`} className="mtl-row">
            <button
              type="button"
              className="mtl-row__main"
              onClick={() => go({ kind: 'reader', path: h.path, fileKind: kindOf(h.kind, h.path) })}
            >
              <span className="mtl-row__text">
                <span className="mtl-row__title">{h.name || h.path}</span>
                <span className="mtl-row__sub">
                  {h.line > 0 ? `${m.mobileSearchLine(h.line)} · ` : ''}
                  {h.snippet}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
