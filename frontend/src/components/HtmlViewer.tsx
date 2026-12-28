import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getHtmlViewUrl } from '../api/client';
import { useT } from '../i18n/useT';
import { declaresViewport, fitScale, PROBE_WIDTH } from '../utils/htmlFit';
import { frameSrc, isOwnViewHref, rememberShown, viewPrefix } from '../utils/htmlView';

/** Paths that already showed the "needs the internet" note (synced like other `studymd_` keys). */
const NET_NOTE_KEY = 'studymd_html_net_note_shown';

function readShown(): string[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(NET_NOTE_KEY) || '[]');
    return Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

function markShown(path: string): void {
  try {
    window.localStorage.setItem(NET_NOTE_KEY, JSON.stringify(rememberShown(readShown(), path)));
  } catch {
    // ignore storage errors
  }
}

/** The first 64 KB of the page (enough to see its <head>). */
async function readHead(src: string): Promise<string> {
  const res = await fetch(src, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!res.ok || !res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (text.length < 65536) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  void reader.cancel().catch(() => {});
  return text;
}

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; src: string; prefix: string | null; layoutWidth: number | null }
  | { kind: 'error'; message: string }
  | { kind: 'blocked' };

interface Props {
  path: string;
  /**
   * Phone: a page that declares no viewport is laid out at PROBE_WIDTH and scaled down to fit
   * the screen (with zoom buttons). Desktop leaves it off: the page fills the area as it is.
   */
  fit?: boolean;
}

/**
 * Shows an HTML file read-only in a sandboxed iframe (scripts on, no same-origin, no referrer).
 * The address is a short-lived ticket from `POST /api/view/html`; every mount (and "Open again")
 * gets a new one, so a ticket that ran out (10 min, 401) is never reused.
 * Parents key this by path.
 */
export default function HtmlViewer({ path, fit = false }: Props) {
  const m = useT();
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [netNote, setNetNote] = useState(() => !readShown().includes(path));
  const frameRef = useRef<HTMLIFrameElement>(null);
  const loads = useRef(0);

  useEffect(() => {
    if (netNote) markShown(path);
    // Once per mount: the note stays up until closed, and is not shown for this file again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    let alive = true;
    setState({ kind: 'loading' });
    (async () => {
      try {
        const rel = await getHtmlViewUrl(path);
        const src = frameSrc(rel, window.location);
        let layoutWidth: number | null = null;
        if (fit) {
          // The frame is cross-origin to us (sandbox without allow-same-origin), so its
          // viewport tag can't be read from it: read the page's head once instead.
          const head = await readHead(src).catch(() => '');
          layoutWidth = declaresViewport(head) ? null : PROBE_WIDTH;
        }
        if (!alive) return;
        loads.current = 0;
        setState({ kind: 'ready', src, prefix: viewPrefix(rel), layoutWidth });
      } catch (err) {
        if (alive) setState({ kind: 'error', message: (err as Error).message || String(err) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [path, fit, attempt]);

  /*
   * Self-navigation guard. A sandboxed page can still navigate its own frame to an outside
   * address (`location.href = 'https://…'`, a plain link, a form): CSP can't stop that. Every
   * navigation of the frame fires `load`, so: the first load is our page; any later load is
   * allowed only if we can positively confirm it is still under our `/view/<same ticket>/`.
   * The frame has an opaque origin (no allow-same-origin), so reading
   * `contentWindow.location` throws and in practice every second load is stopped: the frame is
   * unloaded at once and a notice offers "Open again" (a new ticket). This also stops a page
   * reloading itself after its ticket ran out (a 401 we can't see from here) and links between
   * pages of a multi-page HTML set. In-page jumps (`#section`) and script-built tabs don't
   * fire `load`, so footnotes and tab scripts keep working. Android also blocks outside
   * navigation natively (shouldOverrideUrlLoading).
   */
  const onLoad = useCallback(() => {
    if (state.kind !== 'ready') return;
    loads.current += 1;
    if (loads.current === 1) return;
    let href: string | null = null;
    try {
      href = frameRef.current?.contentWindow?.location.href ?? null;
    } catch {
      href = null;
    }
    const origin = new URL(state.src, window.location.href).origin;
    if (state.prefix && isOwnViewHref(href, state.prefix, origin)) return;
    if (frameRef.current) frameRef.current.src = 'about:blank';
    setState({ kind: 'blocked' });
  }, [state]);

  const openAgain = useCallback(() => setAttempt((n) => n + 1), []);
  // Phone (fit): the phone's 44 px buttons (mobile.css is loaded there); desktop: small ones.
  const actionBtn = fit
    ? 'mtl-mobile__btn mtl-mobile__btn--wide mt-2'
    : 'mt-2 rounded-sm border border-slate-500/50 px-3 py-1.5';
  const closeBtn = fit ? 'mtl-mobile__btn shrink-0' : 'shrink-0 px-2 py-1';

  return (
    <div className="flex h-full w-full min-h-0 flex-col" data-testid="html-viewer">
      {netNote ? (
        <div className="flex items-center justify-between gap-2 bg-slate-500/15 px-3 py-1.5 text-xs" data-testid="html-net-note">
          <span>{m.htmlNetNote}</span>
          <button type="button" className={closeBtn} aria-label={m.mobileClose} onClick={() => setNetNote(false)}>
            ✕
          </button>
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        {state.kind === 'loading' ? (
          <p className="p-4 text-sm opacity-70">{m.htmlLoading}</p>
        ) : state.kind === 'error' ? (
          <div className="p-4 text-sm">
            <p>{m.htmlLoadFailed(state.message)}</p>
            <button type="button" className={actionBtn} onClick={openAgain}>
              {m.htmlOpenAgain}
            </button>
          </div>
        ) : state.kind === 'blocked' ? (
          <div className="p-4 text-sm" role="alert" data-testid="html-blocked">
            <p>{m.htmlNavBlocked}</p>
            <button type="button" className={actionBtn} onClick={openAgain}>
              {m.htmlOpenAgain}
            </button>
          </div>
        ) : state.layoutWidth ? (
          <FittedFrame key={state.src} src={state.src} width={state.layoutWidth} frameRef={frameRef} onLoad={onLoad} />
        ) : (
          <Frame key={state.src} src={state.src} frameRef={frameRef} onLoad={onLoad} className="absolute inset-0 h-full w-full" />
        )}
      </div>
    </div>
  );
}

function Frame({
  src,
  frameRef,
  onLoad,
  className,
  style,
}: {
  src: string;
  frameRef: React.RefObject<HTMLIFrameElement | null>;
  onLoad: () => void;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <iframe
      ref={frameRef}
      src={src}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      title="html"
      onLoad={onLoad}
      className={`border-0 bg-white ${className ?? ''}`}
      style={style}
    />
  );
}

/** A page laid out at `width` px, scaled to fit the area at first open; − / + change the scale. */
function FittedFrame({
  src,
  width,
  frameRef,
  onLoad,
}: {
  src: string;
  width: number;
  frameRef: React.RefObject<HTMLIFrameElement | null>;
  onLoad: () => void;
}) {
  const m = useT();
  const boxRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  const [scale, setScale] = useState(1);
  const [fitted, setFitted] = useState(1);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    let last: { w: number; h: number } | null = null;
    let fittedAt = 0;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w === 0 || h === 0 || (last && last.w === w && last.h === h)) return;
      // A new width (first open, phone turned): fit again. Height only (toolbar, keyboard) or a
      // scrollbar coming and going (a few px): keep the zoom, so the two never chase each other.
      const refit = !fittedAt || Math.abs(fittedAt - w) > 24;
      last = { w, h };
      setBox({ w, h });
      if (refit) {
        fittedAt = w;
        const s = fitScale(width, w);
        setFitted(s);
        setScale(s);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [width]);

  const h = box ? box.h : 0;
  return (
    <div className="absolute inset-0 flex flex-col">
      <div ref={boxRef} className="relative min-h-0 flex-1 overflow-auto" style={{ touchAction: 'pan-x pan-y pinch-zoom' }}>
        {box ? (
          <div style={{ width: width * scale, height: h }}>
            <Frame
              src={src}
              frameRef={frameRef}
              onLoad={onLoad}
              style={{
                width,
                height: h / scale,
                transform: `scale(${scale})`,
                transformOrigin: '0 0',
              }}
            />
          </div>
        ) : null}
      </div>
      {/* Only used on the phone (fit), so the phone's 44 px button class applies. */}
      <div className="flex shrink-0 justify-end gap-1 p-1">
        <button type="button" className="mtl-mobile__btn border border-slate-500/40" aria-label={m.htmlZoomOut} onClick={() => setScale((s) => Math.max(0.2, s / 1.25))}>
          −
        </button>
        <button type="button" className="mtl-mobile__btn border border-slate-500/40" onClick={() => setScale(fitted)}>
          {m.htmlZoomFit}
        </button>
        <button type="button" className="mtl-mobile__btn border border-slate-500/40" aria-label={m.htmlZoomIn} onClick={() => setScale((s) => Math.min(3, s * 1.25))}>
          +
        </button>
      </div>
    </div>
  );
}
