import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ImageOff } from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import type { Pluggable } from 'unified';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import {
  Copy,
  Check,
  Info,
  Lightbulb,
  AlertTriangle,
  AlertOctagon,
  HelpCircle,
  Bookmark,
} from 'lucide-react';
import { extractToc, isRemoteUrl, markdownExtrasNeeded, remoteHost } from '../utils/markdown';
import { isNoteHref } from '../utils/noteLink';
import type { TocItem } from '../types';
import { t } from '../i18n/index.ts';
import { useLang, useT } from '../i18n/useT.ts';
import { remarkPluginsFor } from '../utils/remarkPlugins';
import { DropSpotMark } from './DropSpotMark';
import { hasDropSpot } from '../utils/dropSpot';
import rehypeTopSourcePositions, { rehypeRecordTopPositions } from '../utils/rehypeTopSourcePositions';
import rehypeVirtualDropSpot from '../utils/rehypeVirtualDropSpot';
import type { PreviewDropTarget } from '../utils/previewDrop';

// Only class names produced by the Markdown pipeline are kept, so a note can't
// borrow app styles (e.g. "fixed inset-0") to draw over the screen.
const SAFE_CLASS_NAME: [string, ...(string | RegExp)[]] = [
  'className',
  /^language-./,
  /^hljs/,
  /^math/,
  /^katex/,
  /^footnote/,
  /^data-footnote/,
  'contains-task-list',
  'task-list-item',
];

const SANITIZE_SCHEMA = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames || []),
    'details',
    'summary',
    'section',
    'mark',
  ],
  attributes: {
    ...(defaultSchema.attributes || {}),
    details: ['open'],
    code: [SAFE_CLASS_NAME],
    span: [...(defaultSchema.attributes?.span || []), SAFE_CLASS_NAME],
    div: [...(defaultSchema.attributes?.div || []), [...SAFE_CLASS_NAME, 'mtl-drop-spot'], 'dataMode'],
    ul: [...(defaultSchema.attributes?.ul || []), SAFE_CLASS_NAME],
    ol: [...(defaultSchema.attributes?.ol || []), SAFE_CLASS_NAME],
    li: [SAFE_CLASS_NAME],
    a: [
      ...(defaultSchema.attributes?.a || []),
      'dataFootnoteRef',
      'dataFootnoteBackref',
      'ariaDescribedBy',
      'dataWikiTarget',
    ],
    section: ['dataFootnotes', SAFE_CLASS_NAME],
  },
};

type RehypePlugins = NonNullable<React.ComponentProps<typeof ReactMarkdown>['rehypePlugins']>;
type RehypePlugin = RehypePlugins[number];

// Wikilinks ([[note]]) load only when Settings › Extra features › links is on.
let wikiPlugin: Pluggable | null = null;
let wikiLoading: Promise<void> | null = null;

function loadWiki(): Promise<void> {
  wikiLoading ??= import('../utils/remarkWikiLink').then((m) => {
    wikiPlugin = m.default;
  });
  return wikiLoading;
}
// IMPORTANT: rehypeSanitize runs right after rehypeRaw (before rehypeKatex & rehypeHighlight)
// so untrusted raw HTML is stripped while KaTeX math and syntax highlighting render cleanly.
const BASE_REHYPE_PLUGINS: RehypePlugins = [rehypeRaw, [rehypeSanitize, SANITIZE_SCHEMA]];

// KaTeX and highlight.js are the heaviest parts of the page, so they load only when a note
// needs them (see markdownExtrasNeeded). Loaded once per app session, then reused.
let mathPlugin: RehypePlugin | null = null;
let codePlugin: RehypePlugin | null = null;
let mathLoading: Promise<void> | null = null;
let codeLoading: Promise<void> | null = null;

function loadMath(): Promise<void> {
  mathLoading ??= Promise.all([import('rehype-katex'), import('katex/dist/katex.min.css')]).then(
    ([m]) => {
      mathPlugin = [m.default, { trust: false, strict: 'ignore', maxSize: 20, maxExpand: 200, throwOnError: false }];
    }
  );
  return mathLoading;
}

function loadCode(): Promise<void> {
  codeLoading ??= import('rehype-highlight').then((m) => {
    codePlugin = [m.default, { detect: false, ignoreMissing: true }];
  });
  return codeLoading;
}

function getTextFromChildren(children: React.ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number') {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map(getTextFromChildren).join('');
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(children) && children.props?.children) {
    return getTextFromChildren(children.props.children);
  }
  return '';
}

const CALLOUT_STYLES: Record<
  string,
  { label: string; border: string; bg: string; titleColor: string; Icon: React.FC<{ className?: string }> }
> = {
  note: {
    label: 'Note',
    border: 'border-sky-500/50',
    bg: 'bg-sky-500/10',
    titleColor: 'text-sky-400',
    Icon: Info,
  },
  info: {
    label: 'Info',
    border: 'border-sky-500/50',
    bg: 'bg-sky-500/10',
    titleColor: 'text-sky-400',
    Icon: Info,
  },
  tip: {
    label: 'Tip',
    border: 'border-emerald-500/50',
    bg: 'bg-emerald-500/10',
    titleColor: 'text-emerald-400',
    Icon: Lightbulb,
  },
  important: {
    label: 'Important',
    border: 'border-indigo-500/50',
    bg: 'bg-indigo-500/10',
    titleColor: 'text-indigo-300',
    Icon: Bookmark,
  },
  warning: {
    label: 'Warning',
    border: 'border-amber-500/50',
    bg: 'bg-amber-500/10',
    titleColor: 'text-amber-400',
    Icon: AlertTriangle,
  },
  caution: {
    label: 'Caution',
    border: 'border-rose-500/50',
    bg: 'bg-rose-500/10',
    titleColor: 'text-rose-400',
    Icon: AlertOctagon,
  },
  question: {
    label: 'Question',
    border: 'border-purple-500/50',
    bg: 'bg-purple-500/10',
    titleColor: 'text-purple-400',
    Icon: HelpCircle,
  },
};

const CodeBlock: React.FC<{ children?: React.ReactNode; srcAttrs?: Record<string, number> }> = React.memo(({ children, srcAttrs }) => {
  const tr = useT();
  const [copied, setCopied] = useState(false);

  let codeText = '';
  let lang = '';
  if (React.isValidElement(children)) {
    const className = (children.props as { className?: string })?.className || '';
    const langMatch = className.match(/language-([\w-]+)/);
    if (langMatch) lang = langMatch[1];
    codeText = getTextFromChildren((children.props as { children?: React.ReactNode })?.children);
  } else {
    codeText = getTextFromChildren(children);
  }

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(codeText.replace(/\n$/, ''));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div {...srcAttrs} className="group/code relative my-3 overflow-hidden rounded-lg border border-slate-800 bg-slate-900">
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-slate-950/50 px-3 py-1 text-[10px] text-slate-400">
        <span className="font-mono uppercase tracking-wider">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[10px] text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              {tr.copied}
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              {tr.copy}
            </>
          )}
        </button>
      </div>
      <pre className="my-0! overflow-x-auto border-0! bg-transparent! p-3.5 text-xs leading-relaxed">
        {children}
      </pre>
    </div>
  );
});

interface HastLike {
  position?: {
    start?: { line?: number; offset?: number };
    end?: { line?: number; offset?: number };
  };
}

interface RichMarkdownProps {
  content: string;
  enableHeadingIds?: boolean;
  /**
   * Headings already worked out for `tocSource`; used when it is the text shown
   * (otherwise they are worked out here). Changing only these never redraws.
   */
  toc?: TocItem[];
  tocSource?: string;
  /** Adds data-src-start/end (source offsets) on block elements. */
  sourcePositions?: boolean;
  /** Called with the 1-based source line of the clicked task item. */
  onToggleCheckbox?: (line: number) => void;
  /** Return true when the footnote was found and shown. */
  onFootnoteClick?: (fnKey: string) => boolean;
  /** Turns [[note]] into links (Settings › Extra features). */
  wikiLinks?: boolean;
  /** Called with the link's target text (before `|`). Read through a ref; changing it never redraws. */
  onWikiLinkClick?: (target: string) => void;
  /**
   * Called with the `href` of an ordinary link to another note (`[x](other.md)`), which then
   * opens inside the app. Without it such links are plain text: a new browser tab would have no
   * session of its own. External http(s) links are not affected. Read through a ref.
   */
  onNoteLinkClick?: (href: string) => void;
  /**
   * With no marker line in `content`, draws a virtual drop pin after the last block (it writes
   * nothing until it is dragged somewhere).
   */
  showVirtualDropSpot?: boolean;
  /** Makes the preview pin draggable: called with where it was dropped. Read through a ref. */
  onMoveDropSpot?: (target: PreviewDropTarget) => void;
  /** Shows the pin's "back to the end" button (removes the marker line). Read through a ref. */
  onResetDropSpot?: () => void;
  /** Toggles the placed pin between child and same heading alignment. Read through a ref. */
  onToggleDropSpotMode?: () => void;
}

/** Scrolls to an in-page anchor (#id) inside the nearest Markdown container. */
function scrollToAnchor(from: HTMLElement, rawId: string): boolean {
  let id = rawId;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    // keep raw
  }
  if (!id) return false;
  const root = (from.closest('.markdown-body, .prose') as HTMLElement | null) || document.body;
  const candidates = [id, `user-content-${id}`, `user-content-user-content-${id.replace(/^user-content-/, '')}`];
  let target: Element | null = null;
  for (const c of candidates) {
    target = root.querySelector(`[id="${CSS.escape(c)}"]`);
    if (target) break;
  }
  if (!target) {
    const lowered = id.toLowerCase();
    target =
      root.querySelector(`[data-heading-id="${CSS.escape(id)}"]`) ||
      root.querySelector(`[data-heading-id="${CSS.escape(lowered)}"]`);
  }
  if (!target) return false;
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return true;
}

/**
 * Heading ids are always right for the text being rendered (from `toc` when it
 * matches, else worked out), so a new `toc`/`tocSource` alone needs no new render
 * (a big note would otherwise be parsed again).
 */
function sameRender(prev: RichMarkdownProps, next: RichMarkdownProps): boolean {
  return (
    prev.content === next.content &&
    prev.enableHeadingIds === next.enableHeadingIds &&
    prev.sourcePositions === next.sourcePositions &&
    prev.onToggleCheckbox === next.onToggleCheckbox &&
    prev.onFootnoteClick === next.onFootnoteClick &&
    Boolean(prev.wikiLinks) === Boolean(next.wikiLinks) &&
    Boolean(prev.onNoteLinkClick) === Boolean(next.onNoteLinkClick) &&
    Boolean(prev.showVirtualDropSpot) === Boolean(next.showVirtualDropSpot) &&
    Boolean(prev.onMoveDropSpot) === Boolean(next.onMoveDropSpot) &&
    Boolean(prev.onResetDropSpot) === Boolean(next.onResetDropSpot) &&
    Boolean(prev.onToggleDropSpotMode) === Boolean(next.onToggleDropSpotMode)
  );
}

export const RichMarkdown: React.FC<RichMarkdownProps> = React.memo(
  ({
    content,
    toc,
    tocSource,
    enableHeadingIds = false,
    sourcePositions = false,
    onToggleCheckbox,
    onFootnoteClick,
    wikiLinks = false,
    onWikiLinkClick,
    onNoteLinkClick,
    showVirtualDropSpot = false,
    onMoveDropSpot,
    onResetDropSpot,
    onToggleDropSpotMode,
  }) => {
    // Once per shown text (not per keystroke: the preview only redraws when `content` changes).
    const contentHasMarker = useMemo(() => hasDropSpot(content), [content]);
    const dropPinBlocks = sourcePositions && (showVirtualDropSpot || Boolean(onMoveDropSpot));
    const virtualPin = showVirtualDropSpot && !contentHasMarker;
    const needs = useMemo(() => markdownExtrasNeeded(content), [content]);
    // Bumped when an add-on finishes loading, so the note renders again with it.
    const [extrasLoaded, setExtrasLoaded] = useState(0);
    useEffect(() => {
      let alive = true;
      const done = () => {
        if (alive) setExtrasLoaded((n) => n + 1);
      };
      // A failed load (e.g. app updated underneath) keeps the plain render; the next edit or note retries.
      if (needs.math && !mathPlugin) {
        loadMath().then(done, () => {
          mathLoading = null;
        });
      }
      if (needs.code && !codePlugin) {
        loadCode().then(done, () => {
          codeLoading = null;
        });
      }
      if (wikiLinks && !wikiPlugin) {
        loadWiki().then(done, () => {
          wikiLoading = null;
        });
      }
      return () => {
        alive = false;
      };
    }, [needs.math, needs.code, content, wikiLinks]);

    const rehypePlugins = useMemo<RehypePlugins>(() => {
      const list = [...BASE_REHYPE_PLUGINS];
      // Offsets on every top-level block (KaTeX ones too), for dropping the preview pin. Only the
      // note preview: chat answers keep their own blocks for "clip part".
      if (dropPinBlocks) list.push(rehypeRecordTopPositions);
      if (needs.math && mathPlugin) list.push(mathPlugin);
      if (needs.code && codePlugin) list.push(codePlugin);
      if (dropPinBlocks) list.push(rehypeTopSourcePositions);
      // The virtual pin goes in the tree (not after it), so it sits above the footnotes section.
      if (virtualPin) list.push(rehypeVirtualDropSpot);
      return list;
      // extrasLoaded: re-read the module-level plugins after one finishes loading.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [needs.math, needs.code, extrasLoaded, dropPinBlocks, virtualPin]);

    // Heading ids come from the same TOC list the sidebar uses (looked up by
    // source line), so clicking a TOC entry always finds its heading.
    const headingIdByLine = useMemo(() => {
      const map = new Map<number, string>();
      if (!enableHeadingIds) return map;
      const items = toc && tocSource === content ? toc : extractToc(content);
      for (const item of items) map.set(item.line, item.id);
      return map;
      // toc/tocSource: only read when the shown text changes (see sameRender).
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [content, enableHeadingIds]);

    // Components are kept stable (values read through refs) so React updates
    // the rendered blocks in place instead of re-creating them on every edit.
    const headingIdByLineRef = useRef(headingIdByLine);
    headingIdByLineRef.current = headingIdByLine;
    const onToggleRef = useRef(onToggleCheckbox);
    onToggleRef.current = onToggleCheckbox;
    const onFootnoteRef = useRef(onFootnoteClick);
    onFootnoteRef.current = onFootnoteClick;
    const onWikiRef = useRef(onWikiLinkClick);
    onWikiRef.current = onWikiLinkClick;
    const canToggle = Boolean(onToggleCheckbox);
    const canFootnote = Boolean(onFootnoteClick);
    const canWiki = wikiLinks && Boolean(onWikiLinkClick);
    const onNoteLinkRef = useRef(onNoteLinkClick);
    onNoteLinkRef.current = onNoteLinkClick;
    const canNoteLink = Boolean(onNoteLinkClick);
    const onMoveDropRef = useRef(onMoveDropSpot);
    onMoveDropRef.current = onMoveDropSpot;
    const onResetDropRef = useRef(onResetDropSpot);
    onResetDropRef.current = onResetDropSpot;
    const onToggleDropModeRef = useRef(onToggleDropSpotMode);
    onToggleDropModeRef.current = onToggleDropSpotMode;
    const canMoveDrop = Boolean(onMoveDropSpot);
    const canResetDrop = Boolean(onResetDropSpot);
    const canToggleDropMode = Boolean(onToggleDropSpotMode);
    // Stable, so the pin's props don't change while typing.
    const moveDrop = useMemo(
      () => (canMoveDrop ? (target: PreviewDropTarget) => onMoveDropRef.current?.(target) : undefined),
      [canMoveDrop]
    );
    const resetDrop = useMemo(() => (canResetDrop ? () => onResetDropRef.current?.() : undefined), [canResetDrop]);
    const toggleDropMode = useMemo(
      () => (canToggleDropMode ? () => onToggleDropModeRef.current?.() : undefined),
      [canToggleDropMode]
    );

    // The link/image labels read the current language when the components are built, so rebuild on a language change.
    const lang = useLang();
    const components = useMemo((): Components => {
      const src = (node: unknown): Record<string, number> | undefined => {
        if (!sourcePositions) return undefined;
        const pos = (node as HastLike | undefined)?.position;
        const start = pos?.start?.offset;
        const end = pos?.end?.offset;
        if (typeof start !== 'number' || typeof end !== 'number') return undefined;
        return { 'data-src-start': start, 'data-src-end': end };
      };

      const headingId = (node: unknown) => {
        if (!enableHeadingIds) return undefined;
        const line = (node as HastLike | undefined)?.position?.start?.line;
        return typeof line === 'number' ? headingIdByLineRef.current.get(line) : undefined;
      };

      const heading = (Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') =>
        ({ node, children, ...props }: { node?: unknown; children?: React.ReactNode } & React.HTMLAttributes<HTMLHeadingElement>) => (
          <Tag data-heading-id={headingId(node)} {...src(node)} {...props}>
            {children}
          </Tag>
        );

      return {
        h1: heading('h1'),
        h2: heading('h2'),
        h3: heading('h3'),
        h4: heading('h4'),
        h5: heading('h5'),
        h6: heading('h6'),
        div: ({ node: _node, children, ...props }) =>
          typeof props.className === 'string' && props.className.split(/\s+/).includes('mtl-drop-spot') ? (
            props.className.split(/\s+/).includes('mtl-drop-spot--virtual') ? (
              <DropSpotMark virtual onMove={moveDrop} />
            ) : (
              <DropSpotMark
                mode={(props as Record<string, unknown>)['data-mode'] === 'same' ? 'same' : 'child'}
                onMove={moveDrop}
                onReset={resetDrop}
                onToggleMode={toggleDropMode}
              />
            )
          ) : (
            <div {...props}>{children}</div>
          ),
        p: ({ node, children, ...props }) => (
          <p {...src(node)} {...props}>
            {children}
          </p>
        ),
        ul: ({ node, children, ...props }) => (
          <ul {...src(node)} {...props}>
            {children}
          </ul>
        ),
        ol: ({ node, children, ...props }) => (
          <ol {...src(node)} {...props}>
            {children}
          </ol>
        ),
        li: ({ node, children, ...props }) => {
          const line = (node as HastLike | undefined)?.position?.start?.line;
          return (
            <li data-src-line={line} {...src(node)} {...props}>
              {children}
            </li>
          );
        },
        table: ({ node, children, ...props }) => (
          <table {...src(node)} {...props}>
            {children}
          </table>
        ),
        details: ({ node, children, ...props }) => (
          <details {...src(node)} {...props}>
            {children}
          </details>
        ),
        pre: ({ node, children }) => <CodeBlock srcAttrs={src(node)}>{children}</CodeBlock>,
        img: ({ node: _node, src: imgSrc, alt, ...props }) => {
          if (isRemoteUrl(imgSrc)) {
            // Remote images are not loaded (privacy + offline); show a link instead.
            return (
              <a
                href={imgSrc}
                target="_blank"
                rel="noreferrer noopener"
                title={alt || imgSrc}
                className="not-prose inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 no-underline hover:border-indigo-500 hover:text-slate-100"
              >
                <ImageOff className="h-3 w-3 shrink-0 text-slate-500" />
                {t().externalImage(remoteHost(imgSrc || ''))}
              </a>
            );
          }
          return <img src={imgSrc} alt={alt} loading="lazy" {...props} />;
        },
        blockquote: ({ node, children, ...props }) => {
          const childArray = React.Children.toArray(children);
          // Find first non-whitespace React element (usually <p>)
          const firstElemIdx = childArray.findIndex((c) => React.isValidElement(c));
          if (firstElemIdx !== -1) {
            const firstElem = childArray[firstElemIdx] as React.ReactElement<{
              children?: React.ReactNode;
            }>;
            const pChildren = React.Children.toArray(firstElem.props?.children);
            const firstText = typeof pChildren[0] === 'string' ? pChildren[0] : '';
            const headerMatch = firstText.match(/^\[!(\w+)\][+-]?\s*([^\n]*)(?:\n([\s\S]*))?$/i);
            if (headerMatch) {
              const typeKey = headerMatch[1].toLowerCase();
              const style = CALLOUT_STYLES[typeKey] || CALLOUT_STYLES.note;
              const customTitle = headerMatch[2]?.trim() || style.label;
              const Icon = style.Icon;

              // Preserve all remaining inline React nodes (bold, code, links, math, mark, etc.)
              const restInFirstP: React.ReactNode[] = [];
              if (headerMatch[3]) {
                restInFirstP.push(headerMatch[3]);
              }
              let startSlice = 1;
              // Skip leading <br> inserted by remarkBreaks right after the callout header line
              if (
                pChildren[1] &&
                React.isValidElement(pChildren[1]) &&
                pChildren[1].type === 'br'
              ) {
                startSlice = 2;
              }
              restInFirstP.push(...pChildren.slice(startSlice));

              const restBlocks = childArray.slice(firstElemIdx + 1);
              const hasBody = restInFirstP.length > 0 || restBlocks.length > 0;

              return (
                <div
                  {...src(node)}
                  className={`my-3 rounded-lg border-l-4 ${style.border} ${style.bg} px-4 py-3 text-sm`}
                >
                  <div
                    className={`mb-1 flex items-center gap-1.5 font-semibold ${style.titleColor}`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{customTitle}</span>
                  </div>
                  {hasBody && (
                    <div className="space-y-1.5 text-slate-200 leading-relaxed [&>p]:my-1">
                      {restInFirstP.length > 0 && <p>{restInFirstP}</p>}
                      {restBlocks}
                    </div>
                  )}
                </div>
              );
            }
          }
          return (
            <blockquote {...src(node)} {...props}>
              {children}
            </blockquote>
          );
        },
        input: ({ node: _node, type, checked, disabled: _disabled, ...props }) => {
          if (type === 'checkbox') {
            if (canToggle) {
              return (
                <input
                  type="checkbox"
                  checked={Boolean(checked)}
                  onChange={(e) => {
                    const li = (e.currentTarget as HTMLElement).closest('[data-src-line]');
                    const line = Number(li?.getAttribute('data-src-line'));
                    if (Number.isFinite(line) && line > 0) onToggleRef.current?.(line);
                  }}
                  className="mr-1.5 h-3.5 w-3.5 cursor-pointer rounded-sm border-slate-600 align-middle accent-indigo-500"
                  {...props}
                />
              );
            }
            return (
              <input
                type="checkbox"
                checked={Boolean(checked)}
                readOnly
                className="mr-1.5 h-3.5 w-3.5 rounded-sm border-slate-600 align-middle accent-indigo-500"
                {...props}
              />
            );
          }
          return <input type={type} checked={checked} {...props} />;
        },
        a: ({ node: _node, href, children, ...props }) => {
          const wikiTarget = (props as Record<string, unknown>)['data-wiki-target'];
          if (typeof wikiTarget === 'string') {
            if (!canWiki) return <span>{children}</span>;
            const open = () => onWikiRef.current?.(wikiTarget);
            return (
              <a
                role="link"
                tabIndex={0}
                data-wiki-target={wikiTarget}
                title={t().wikiLinkTitle(wikiTarget)}
                onClick={(e) => {
                  e.preventDefault();
                  open();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    open();
                  }
                }}
              >
                {children}
              </a>
            );
          }
          const isFnRef =
            Boolean(href) &&
            ((href!.startsWith('#') && href!.includes('fn-')) ||
              (props as Record<string, unknown>)['data-footnote-ref'] !== undefined);
          if (isFnRef && href && canFootnote) {
            const keyMatch = href.match(/fn-(.+)$/);
            const fnKey = keyMatch ? keyMatch[1] : getTextFromChildren(children).trim();
            return (
              <a
                href={href}
                onClick={(e) => {
                  if (onFootnoteRef.current?.(fnKey)) {
                    e.preventDefault();
                  } else if (scrollToAnchor(e.currentTarget, href.slice(1))) {
                    e.preventDefault();
                  }
                }}
                title={t().footnoteLinkTitle}
                {...props}
              >
                {children}
              </a>
            );
          }
          if (href && href.startsWith('#')) {
            // In-page link: scroll inside the app instead of opening a new window.
            return (
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  scrollToAnchor(e.currentTarget, href.slice(1));
                }}
                {...props}
              >
                {children}
              </a>
            );
          }
          if (isNoteHref(href)) {
            // A link to another note: open it inside the app (same tab).
            if (!canNoteLink) return <span>{children}</span>;
            return (
              <a
                href={href}
                data-note-link={href}
                onClick={(e) => {
                  e.preventDefault();
                  onNoteLinkRef.current?.(href);
                }}
                {...props}
              >
                {children}
              </a>
            );
          }
          return (
            <a href={href} target="_blank" rel="noreferrer noopener" {...props}>
              {children}
            </a>
          );
        },
      };
    }, [enableHeadingIds, sourcePositions, canToggle, canFootnote, canWiki, canNoteLink, lang, moveDrop, resetDrop, toggleDropMode]);

    return (
      <ReactMarkdown remarkPlugins={remarkPluginsFor(wikiLinks ? wikiPlugin : null)} rehypePlugins={rehypePlugins} components={components}>
        {content}
      </ReactMarkdown>
    );
  },
  sameRender
);
