import { useCallback, useEffect, useMemo, useState } from 'react';
import { useT } from '../i18n/useT.ts';
import {
  getCapabilities,
  getErrorStatus,
  getPositions,
  getReview,
  listFolders,
  listNotesInfo,
  localToday,
  type Capabilities,
  type PositionEntry,
  type ReviewList,
} from '../api/client.ts';
import type { NoteSummary } from '../types.ts';
import type { Screen } from './nav.ts';
import FileRow, { displayName, kindOf } from './FileRow.tsx';
import FileActionSheet, { type FileChange, type SheetTarget } from './FileActionSheet.tsx';
import NotesFolderBanner, { folderErrorMessage } from './NotesFolderBanner.tsx';
import ReviewCard from './ReviewCard.tsx';
import { positionSavesDone } from './readerPos.ts';
import { readOpenedAt, sortRecents } from './recents.ts';
import { loadMobileSettings } from './settings.ts';
import { FORGOTTEN_SHOWN_KEY, pickForgotten } from './forgotten.ts';

function readShown(): { day: string; path: string } | null {
  try {
    const v = JSON.parse(window.localStorage.getItem(FORGOTTEN_SHOWN_KEY) || 'null');
    return v && typeof v.day === 'string' && typeof v.path === 'string' ? v : null;
  } catch {
    return null;
  }
}

interface Data {
  notes: NoteSummary[];
  folders: string[];
  positions: Record<string, PositionEntry>;
  caps: Capabilities | null;
  review: ReviewList | null;
}

function open(file: { path: string; kind?: string }, go: (s: Screen) => void) {
  go({ kind: 'reader', path: file.path, fileKind: kindOf(file.kind, file.path) });
}

export default function LibraryScreen({
  folder,
  go,
  onChanged,
  notify,
}: {
  folder?: string;
  go: (s: Screen) => void;
  onChanged: (c: FileChange) => void;
  notify: (text: string) => void;
}) {
  const m = useT();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<{ text: string; banner: boolean } | null>(null);
  const [sheet, setSheet] = useState<SheetTarget | null>(null);
  const [tick, setTick] = useState(0);
  const today = localToday();

  const load = useCallback(() => {
    setError(null);
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        // Coming back from the reader: its position save (= "opened") may still be on its way.
        await positionSavesDone();
        const [list, folders, positions, caps, review] = await Promise.all([
          listNotesInfo({ kinds: 'all' }),
          listFolders().catch(() => [] as string[]),
          getPositions(today).catch(() => ({}) as Record<string, PositionEntry>),
          getCapabilities().catch(() => null),
          folder ? Promise.resolve(null) : getReview(today).catch(() => null),
        ]);
        if (alive) setData({ notes: list.notes, folders, positions, caps, review });
      } catch (err) {
        if (!alive) return;
        const banner = getErrorStatus(err) === 503 ? folderErrorMessage(err) : null;
        setError({ text: banner ?? m.mobileLoadFailed((err as Error).message), banner: banner !== null });
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, today]);

  const prefix = folder ? folder + '/' : '';
  const { subfolders, files } = useMemo(() => {
    const subs = new Set<string>();
    const fs: NoteSummary[] = [];
    if (data) {
      for (const f of data.folders) {
        if (f.startsWith(prefix) && f.length > prefix.length) subs.add(f.slice(prefix.length).split('/')[0]);
      }
      for (const n of data.notes) {
        if (!n.path.startsWith(prefix)) continue;
        const rest = n.path.slice(prefix.length);
        const i = rest.indexOf('/');
        if (i >= 0) subs.add(rest.slice(0, i));
        else fs.push(n);
      }
    }
    const byName = (a: string, b: string) => a.localeCompare(b);
    return {
      subfolders: [...subs].sort(byName),
      files: fs.sort((a, b) => byName(displayName(a.name, a.path, kindOf(a.kind, a.path)), displayName(b.name, b.path, kindOf(b.kind, b.path)))),
    };
  }, [data, prefix]);

  const home = !folder;
  const recents = useMemo(() => {
    if (!data || !home) return [];
    return sortRecents(Object.entries(data.positions), readOpenedAt()).slice(0, 10);
  }, [data, home]);

  const forgottenPath = useMemo(() => {
    if (!data || !home || !loadMobileSettings().forgottenCard) return null;
    return pickForgotten(data.notes, data.positions, today, readShown());
  }, [data, home, today]);
  useEffect(() => {
    if (!forgottenPath) return;
    try {
      window.localStorage.setItem(FORGOTTEN_SHOWN_KEY, JSON.stringify({ day: today, path: forgottenPath }));
    } catch {
      // ignore storage errors
    }
  }, [forgottenPath, today]);
  const forgotten = forgottenPath ? data?.notes.find((n) => n.path === forgottenPath) : undefined;

  if (error) {
    return (
      <div>
        {error.banner ? <NotesFolderBanner text={error.text} /> : <p>{error.text}</p>}
        <button type="button" className="mtl-mobile__btn" onClick={load}>
          {m.mobileRetry}
        </button>
      </div>
    );
  }
  if (!data) return <p>{m.mobileLoading}</p>;

  const noteByPath = new Map(data.notes.map((n) => [n.path, n]));
  const empty = subfolders.length === 0 && files.length === 0;

  return (
    <div>
      {data.caps?.notes_fallback && data.caps.notes_dir ? (
        <NotesFolderBanner text={m.mobileFallbackBanner(data.caps.notes_dir)} />
      ) : null}
      {home ? (
        <>
          <button type="button" className="mtl-search" onClick={() => go({ kind: 'search' })} data-testid="search-field">
            {m.mobileSearchPlaceholder}
          </button>
          <ReviewCard
            due={data.review?.due ?? []}
            missing={data.review?.missing ?? []}
            notes={noteByPath}
            onOpen={(i) => {
              const k = kindOf(i.kind, i.path);
              // A PDF goes to the shell's viewer; the rating sheet comes when it closes.
              go({ kind: 'reader', path: i.path, fileKind: k, fromReview: true });
            }}
          />
          {forgotten ? (
            <section className="mtl-card" data-testid="forgotten-card">
              <h2 className="mtl-h2">{m.mobileForgottenTitle}</h2>
              <ul className="mtl-list">
                <FileRow
                  path={forgotten.path}
                  title={displayName(forgotten.name, forgotten.path, kindOf(forgotten.kind, forgotten.path))}
                  kind={kindOf(forgotten.kind, forgotten.path)}
                  subtitle={m.mobileForgottenHint}
                  onOpen={() => open(forgotten, go)}
                  onMore={() => setSheet({ type: 'file', path: forgotten.path, kind: kindOf(forgotten.kind, forgotten.path) })}
                />
              </ul>
            </section>
          ) : null}
          {recents.length > 0 ? (
            <section>
              <h2 className="mtl-h2">{m.mobileRecent}</h2>
              <ul className="mtl-list" data-testid="recents">
                {recents.map(([path, pos]) => {
                  const n = noteByPath.get(path);
                  const kind = kindOf(n?.kind, path);
                  return (
                    <FileRow
                      key={path}
                      path={path}
                      title={displayName(n?.name ?? '', path, kind)}
                      kind={kind}
                      subtitle={pos.opened}
                      missing={!!pos.missing_since}
                      onOpen={() => open({ path, kind }, go)}
                      onMore={() => setSheet({ type: 'file', path, kind })}
                    />
                  );
                })}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}
      {subfolders.length > 0 ? (
        <section>
          <h2 className="mtl-h2">{m.mobileFolders}</h2>
          <ul className="mtl-list" data-testid="folders">
            {subfolders.map((name) => (
              <li key={name} className="mtl-row" data-testid="folder-row" data-path={prefix + name}>
                <button type="button" className="mtl-row__main" onClick={() => go({ kind: 'library', folder: prefix + name })}>
                  <span className="mtl-row__icon" aria-hidden>
                    📁
                  </span>
                  <span className="mtl-row__text">
                    <span className="mtl-row__title">{name}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="mtl-row__more"
                  aria-label={m.mobileActions}
                  onClick={() => setSheet({ type: 'folder', path: prefix + name })}
                  data-testid="folder-more"
                >
                  ⋯
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {files.length > 0 ? (
        <section>
          <h2 className="mtl-h2">{m.mobileFiles}</h2>
          <ul className="mtl-list" data-testid="files">
            {files.map((n) => {
              const kind = kindOf(n.kind, n.path);
              return (
                <FileRow
                  key={n.path}
                  path={n.path}
                  title={displayName(n.name, n.path, kind)}
                  kind={kind}
                  onOpen={() => open(n, go)}
                  onMore={() => setSheet({ type: 'file', path: n.path, kind })}
                />
              );
            })}
          </ul>
        </section>
      ) : null}
      {empty ? <p>{home ? m.mobileEmptyLibrary : m.mobileEmptyFolder}</p> : null}
      {sheet ? (
        <FileActionSheet target={sheet} onClose={() => setSheet(null)} onChanged={onChanged} go={go} notify={notify} />
      ) : null}
    </div>
  );
}
