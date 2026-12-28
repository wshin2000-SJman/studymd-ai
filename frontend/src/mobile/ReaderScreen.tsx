import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../i18n/useT.ts';
import {
  addReview,
  getErrorStatus,
  getNote,
  getPositions,
  getReview,
  listNotesInfo,
  localToday,
  putPosition,
  removeReview,
  type PositionEntry,
  type ReviewRating,
} from '../api/client.ts';
import { RichMarkdown } from '../components/RichMarkdown.tsx';
import HtmlViewer from '../components/HtmlViewer.tsx';
import { toEditorText } from '../utils/noteSafety.ts';
import { resolveReaderLink } from './readerLink.ts';
import { parseWikiTarget, resolveWikiTarget } from '../utils/wikiLink.ts';
import { useLinksFeature } from '../utils/linksFeature.ts';
import type { NoteSummary } from '../types.ts';
import type { Screen } from './nav.ts';
import { kindOf, type FileKind } from './FileRow.tsx';
import { loadMobileSettings, type TextSize } from './settings.ts';
import FileActionSheet, { type FileChange } from './FileActionSheet.tsx';
import ReviewBar from './ReviewBar.tsx';
import { scrollFraction, scrollTopFor, trackPositionSave } from './readerPos.ts';
import { useBackLayer } from './backLayers.ts';
import { setKeepScreenOn } from './bridge.ts';
import { rememberOpened } from './recents.ts';

const FONT_SIZE: Record<TextSize, string> = { s: '15px', m: '17px', l: '19px', xl: '22px' };
/** Wait this long after scrolling stops before saving the position. */
const SAVE_AFTER_MS = 1000;

type Body = { kind: 'loading' } | { kind: 'text'; text: string } | { kind: 'missing' } | { kind: 'error'; message: string };

interface Props {
  path: string;
  fileKind: Exclude<FileKind, 'pdf'>;
  go: (s: Screen) => void;
  onBack: () => void;
  onChanged: (c: FileChange) => void;
  notify: (text: string) => void;
  /** Set while reviewing: shows the rating bar. */
  onRate?: (rating: ReviewRating) => Promise<void>;
}

/**
 * Reading screen for a note (Markdown) or an HTML file. It never saves the note: editing is the
 * ✏️ button (edit screen). Remembers where you were as a scroll fraction (PUT /api/positions).
 */
export default function ReaderScreen({ path, fileKind, go, onBack, onChanged, notify, onRate }: Props) {
  const m = useT();
  const today = localToday();
  const [settings] = useState(loadMobileSettings);
  const [body, setBody] = useState<Body>({ kind: 'loading' });
  const [position, setPosition] = useState<PositionEntry | null | undefined>(undefined);
  const [starred, setStarred] = useState<boolean | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'menu' | 'info' | null>(null);
  const [rating, setRating] = useState(false);
  const linksOn = useLinksFeature();
  // The info sheet (the ⋯ menu is a FileActionSheet, which takes back itself).
  useBackLayer(() => setSheet(null), sheet === 'info');

  // "Keep the screen on" is for reading: on while this screen is open, off when it closes.
  useEffect(() => {
    if (!settings.keepScreenOn) return;
    setKeepScreenOn(true);
    return () => setKeepScreenOn(false);
  }, [settings.keepScreenOn]);

  const scrollRef = useRef<HTMLDivElement>(null);
  /** Last known fraction; null until we know it (loaded or scrolled), so a failed load never saves 0. */
  const fractionRef = useRef<number | null>(null);
  const saveTimer = useRef<number | null>(null);
  const restored = useRef(false);
  const touched = useRef(false);
  /** Set when the restore itself moves the page: that scroll event saves nothing. */
  const restoreScroll = useRef(false);
  const goRef = useRef(go);
  goRef.current = go;

  // Note text and saved position, together.
  useEffect(() => {
    let alive = true;
    rememberOpened(path);
    getPositions(today)
      .then((all) => {
        if (!alive) return;
        const p = all[path] ?? null;
        setPosition(p);
        if (fractionRef.current === null) fractionRef.current = p?.pos ?? 0;
      })
      .catch(() => alive && setPosition(null));
    if (fileKind === 'md') {
      getNote(path)
        .then((n) => alive && setBody({ kind: 'text', text: toEditorText(n.content) }))
        .catch((err) => {
          if (!alive) return;
          setBody(getErrorStatus(err) === 404 ? { kind: 'missing' } : { kind: 'error', message: (err as Error).message });
        });
    }
    getReview(today)
      .then((r) => alive && setStarred(r.all.some((i) => i.path === path)))
      .catch(() => alive && setStarred(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, fileKind]);

  const save = useCallback(() => {
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const pos = fractionRef.current;
    if (pos === null) return;
    trackPositionSave(putPosition({ path, pos, page: null, today: localToday() }));
  }, [path]);

  // Restore once, after the text is first drawn (and once more if late styles/math moved it).
  useEffect(() => {
    if (restored.current || body.kind !== 'text' || position === undefined) return;
    restored.current = true;
    const target = position?.pos ?? 0;
    if (target <= 0) return;
    const apply = () => {
      const el = scrollRef.current;
      if (!el || touched.current) return;
      const top = scrollTopFor(target, el.scrollHeight, el.clientHeight);
      if (top === el.scrollTop) return; // no scroll event would come
      restoreScroll.current = true;
      el.scrollTop = top;
      // A clamped restore may fire no scroll event: do not let the flag swallow a later save.
      window.setTimeout(() => {
        restoreScroll.current = false;
      }, 300);
    };
    const raf = requestAnimationFrame(apply);
    const late = window.setTimeout(apply, 500);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(late);
    };
  }, [body.kind, position]);

  // Leaving the screen or the app: save where we are.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') save();
    };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      save();
    };
  }, [save]);

  // Only three numbers per scroll event; the save waits for a 1 s pause.
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    fractionRef.current = scrollFraction(el.scrollTop, el.scrollHeight, el.clientHeight);
    if (restoreScroll.current) {
      // Our own restore: the position on the server is already this one.
      restoreScroll.current = false;
      return;
    }
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(save, SAVE_AFTER_MS);
  }, [save]);
  const onTouch = useCallback(() => {
    touched.current = true;
    restoreScroll.current = false;
  }, []);

  // Links: the file list is read once, on the first link tap.
  const listRef = useRef<Promise<NoteSummary[]> | null>(null);
  const fileList = useCallback(() => {
    listRef.current ??= listNotesInfo({ kinds: 'all' })
      .then((r) => r.notes)
      .catch((err) => {
        listRef.current = null;
        throw err;
      });
    return listRef.current;
  }, []);
  const showMessage = useCallback((text: string) => {
    setMessage(text);
    window.setTimeout(() => setMessage((cur) => (cur === text ? null : cur)), 4000);
  }, []);
  // Stable callbacks (RichMarkdown redraws when they change, see CLAUDE.md).
  const onWikiLink = useCallback(
    (target: string) => {
      void fileList()
        .then((notes) => {
          const mdPaths = notes.filter((n) => kindOf(n.kind, n.path) === 'md').map((n) => n.path);
          const found = resolveWikiTarget(target, path, mdPaths);
          if (found) goRef.current({ kind: 'reader', path: found, fileKind: 'md' });
          else showMessage(m.noteLinkNotFound(parseWikiTarget(target).target || target));
        })
        .catch((err) => showMessage(m.mobileLoadFailed((err as Error).message)));
    },
    // m changes only with the language; path is fixed for this screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const onNoteLink = useCallback(
    (href: string) => {
      void fileList()
        .then((notes) => {
          // Notes as on the desktop; html opens the html reader, pdf the shell's viewer (go()).
          const found = resolveReaderLink(href, path, notes);
          if (found) goRef.current({ kind: 'reader', path: found.path, fileKind: found.kind });
          else showMessage(m.noteLinkNotFound(href));
        })
        .catch((err) => showMessage(m.mobileLoadFailed((err as Error).message)));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const toggleStar = useCallback(async () => {
    if (starred === null) return;
    try {
      if (starred) await removeReview(path);
      else await addReview(path, localToday());
      setStarred(!starred);
    } catch (err) {
      showMessage(m.readerReviewFailed((err as Error).message));
    }
  }, [starred, path, showMessage, m]);

  const rate = useCallback(
    async (r: ReviewRating) => {
      if (!onRate) return;
      setRating(true);
      try {
        await onRate(r);
      } finally {
        setRating(false);
      }
    },
    [onRate]
  );

  const title = path.split('/').pop() || path;
  const kindLabel = fileKind === 'md' ? m.mobileKindMd : m.mobileKindHtml;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="reader">
      <header className="mtl-mobile__bar">
        <button type="button" className="mtl-mobile__btn" aria-label={m.mobileBack} onClick={onBack}>
          {m.mobileBack}
        </button>
        <h1 className="mtl-mobile__title">{title}</h1>
        <button
          type="button"
          className="mtl-mobile__btn"
          aria-label={starred ? m.readerReviewRemove : m.readerReviewAdd}
          aria-pressed={starred === true}
          disabled={starred === null}
          onClick={() => void toggleStar()}
          data-testid="reader-star"
        >
          {starred ? '★' : '☆'}
        </button>
        {fileKind === 'md' ? (
          <button type="button" className="mtl-mobile__btn" aria-label={m.mobileEdit} onClick={() => go({ kind: 'edit', path })}>
            ✏️
          </button>
        ) : null}
        <button type="button" className="mtl-mobile__btn" aria-label={m.mobileMore} onClick={() => setSheet('menu')}>
          ⋯
        </button>
      </header>
      {message ? (
        <div className="mtl-mobile__notice" role="status">
          {message}
        </div>
      ) : null}
      {fileKind === 'html' ? (
        <div className="relative min-h-0 flex-1">
          <HtmlViewer key={path} path={path} fit />
        </div>
      ) : (
        <div
          ref={scrollRef}
          className="mtl-mobile__body markdown-body"
          onScroll={onScroll}
          onPointerDown={onTouch}
          onWheel={onTouch}
          data-testid="reader-body"
        >
          {body.kind === 'loading' ? (
            <p>{m.mobileLoading}</p>
          ) : body.kind === 'missing' ? (
            <p>{m.mobileFileMissing}</p>
          ) : body.kind === 'error' ? (
            <p>{m.mobileLoadFailed(body.message)}</p>
          ) : (
            <article
              className="prose prose-invert prose-slate mx-auto max-w-3xl prose-a:text-indigo-400 prose-code:rounded-sm prose-code:bg-slate-800 prose-code:px-1 prose-code:py-0.5 prose-code:before:content-none prose-code:after:content-none prose-img:rounded-lg"
              style={{ fontSize: FONT_SIZE[settings.textSize], lineHeight: settings.lineSpacing }}
            >
              <RichMarkdown
                content={body.text}
                enableHeadingIds
                wikiLinks={linksOn}
                onWikiLinkClick={onWikiLink}
                onNoteLinkClick={onNoteLink}
              />
            </article>
          )}
        </div>
      )}
      {onRate ? <ReviewBar busy={rating} onRate={(r) => void rate(r)} /> : null}
      {sheet === 'menu' ? (
        <FileActionSheet
          target={{ type: 'file', path, kind: fileKind }}
          onClose={() => setSheet(null)}
          onChanged={onChanged}
          go={go}
          notify={notify}
          reviewItem={false}
          extra={
            <>
              {fileKind === 'md' ? (
                <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide mtl-sheet__item" onClick={() => go({ kind: 'history', path })}>
                  {m.mobileHistory}
                </button>
              ) : null}
              <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide mtl-sheet__item" onClick={() => setSheet('info')}>
                {m.readerInfo}
              </button>
            </>
          }
        />
      ) : sheet ? (
        <div className="mtl-sheet__backdrop" onClick={() => setSheet(null)} data-testid="reader-sheet">
          <div className="mtl-sheet" role="dialog" aria-label={m.readerInfo} onClick={(e) => e.stopPropagation()}>
            <p className="mtl-sheet__title">{title}</p>
            <dl className="mb-2 text-sm">
                <dt className="opacity-70">{m.readerInfoPath}</dt>
                <dd className="mtl-mono mb-2">{path}</dd>
                <dt className="opacity-70">{m.readerInfoKind}</dt>
                <dd className="mb-2">{kindLabel}</dd>
                {position?.opened ? (
                  <>
                    <dt className="opacity-70">{m.readerInfoOpened}</dt>
                    <dd className="mb-2">{position.opened}</dd>
                  </>
                ) : null}
            </dl>
            <button type="button" className="mtl-mobile__btn" onClick={() => setSheet(null)}>
              {m.mobileClose}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
