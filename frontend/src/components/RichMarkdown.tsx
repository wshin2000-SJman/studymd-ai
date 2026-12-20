import React, { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import remarkMath from 'remark-math';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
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
import { slugifyHeading } from '../utils/markdown';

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
    code: [...(defaultSchema.attributes?.code || []), 'className'],
    span: [...(defaultSchema.attributes?.span || []), 'className'],
    div: [...(defaultSchema.attributes?.div || []), 'className'],
    a: [
      ...(defaultSchema.attributes?.a || []),
      'dataFootnoteRef',
      'dataFootnoteBackref',
      'ariaDescribedBy',
    ],
    section: ['dataFootnotes', 'className'],
  },
};

let katexCssLoaded = false;
function ensureKatexCss() {
  if (katexCssLoaded) return;
  katexCssLoaded = true;
  void import('katex/dist/katex.min.css');
}

const REMARK_PLUGINS = [remarkGfm, remarkBreaks, remarkMath];
// IMPORTANT: rehypeSanitize runs right after rehypeRaw (before rehypeKatex & rehypeHighlight)
// so untrusted raw HTML is stripped while KaTeX math and syntax highlighting render cleanly.
const REHYPE_PLUGINS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [
  rehypeRaw,
  [rehypeSanitize, SANITIZE_SCHEMA],
  [rehypeKatex, { trust: false, strict: 'ignore', maxSize: 20, maxExpand: 200, throwOnError: false }],
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
];

function preprocessHighlights(markdown: string): string {
  // Fast path: skip line splitting if no highlight markers exist
  if (!markdown.includes('==')) return markdown;
  // Convert ==text== to <mark>text</mark> outside fenced code blocks, math blocks ($$), and inline code
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let inMathBlock = false;
  return lines
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      if (/^\s*\$\$\s*$/.test(line)) {
        inMathBlock = !inMathBlock;
        return line;
      }
      if (inMathBlock) return line;
      // Split by inline code spans and inline math ($...$) so we don't touch `==` inside them
      return line
        .split(/(`[^`]*`|\$[^$\n]+\$)/g)
        .map((segment, idx) =>
          idx % 2 === 1
            ? segment
            : segment.replace(/==([^=\n]+?)==/g, '<mark>$1</mark>')
        )
        .join('');
    })
    .join('\n');
}

function getTextFromChildren(children: React.ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number') {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map(getTextFromChildren).join('');
  }
  if (React.isValidElement(children) && children.props?.children) {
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

const CodeBlock: React.FC<{ children?: React.ReactNode }> = React.memo(({ children }) => {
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
    <div className="group/code relative my-3 overflow-hidden rounded-lg border border-slate-800 bg-slate-900">
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-slate-950/50 px-3 py-1 text-[10px] text-slate-400">
        <span className="font-mono uppercase tracking-wider">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              복사됨
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              복사
            </>
          )}
        </button>
      </div>
      <pre className="!my-0 overflow-x-auto !border-0 !bg-transparent p-3.5 text-xs leading-relaxed">
        {children}
      </pre>
    </div>
  );
});

interface RichMarkdownProps {
  content: string;
  enableHeadingIds?: boolean;
  onToggleCheckbox?: (index: number) => void;
  onFootnoteClick?: (fnKey: string) => void;
}

export const RichMarkdown: React.FC<RichMarkdownProps> = React.memo(
  ({ content, enableHeadingIds = false, onToggleCheckbox, onFootnoteClick }) => {
    const processed = useMemo(() => preprocessHighlights(content), [content]);

    useEffect(() => {
      if (content.includes('$')) {
        ensureKatexCss();
      }
    }, [content]);

    const slugCount: Record<string, number> = {};
    let checkboxIndex = 0;

    const nextHeadingId = (rawChildren: React.ReactNode) => {
      if (!enableHeadingIds) return undefined;
      const plain = getTextFromChildren(rawChildren).replace(/\[\^\d+\]/g, '').trim();
      const base = slugifyHeading(plain) || 'heading';
      const count = slugCount[base] || 0;
      slugCount[base] = count + 1;
      return count === 0 ? base : `${base}-${count}`;
    };

    return (
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={{
          h1: ({ children, ...props }) => (
            <h1 data-heading-id={nextHeadingId(children)} {...props}>
              {children}
            </h1>
          ),
          h2: ({ children, ...props }) => (
            <h2 data-heading-id={nextHeadingId(children)} {...props}>
              {children}
            </h2>
          ),
          h3: ({ children, ...props }) => (
            <h3 data-heading-id={nextHeadingId(children)} {...props}>
              {children}
            </h3>
          ),
          h4: ({ children, ...props }) => (
            <h4 data-heading-id={nextHeadingId(children)} {...props}>
              {children}
            </h4>
          ),
          h5: ({ children, ...props }) => (
            <h5 data-heading-id={nextHeadingId(children)} {...props}>
              {children}
            </h5>
          ),
          h6: ({ children, ...props }) => (
            <h6 data-heading-id={nextHeadingId(children)} {...props}>
              {children}
            </h6>
          ),
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          blockquote: ({ children, ...props }) => {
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
            return <blockquote {...props}>{children}</blockquote>;
          },
          input: ({ type, checked, disabled: _disabled, ...props }) => {
            if (type === 'checkbox') {
              const idx = checkboxIndex++;
              if (onToggleCheckbox) {
                return (
                  <input
                    type="checkbox"
                    checked={Boolean(checked)}
                    onChange={() => onToggleCheckbox(idx)}
                    className="mr-1.5 h-3.5 w-3.5 cursor-pointer rounded border-slate-600 align-middle accent-indigo-500"
                    {...props}
                  />
                );
              }
              return (
                <input
                  type="checkbox"
                  checked={Boolean(checked)}
                  readOnly
                  className="mr-1.5 h-3.5 w-3.5 rounded border-slate-600 align-middle accent-indigo-500"
                  {...props}
                />
              );
            }
            return <input type={type} checked={checked} {...props} />;
          },
          a: ({ href, children, ...props }) => {
            const isFnRef =
              Boolean(href) &&
              ((href!.startsWith('#') && href!.includes('fn-')) ||
                (props as Record<string, unknown>)['data-footnote-ref'] !== undefined);
            if (isFnRef && href && onFootnoteClick) {
              const keyMatch = href.match(/fn-(.+)$/);
              const fnKey = keyMatch ? keyMatch[1] : getTextFromChildren(children).trim();
              return (
                <a
                  href={href}
                  onClick={(e) => {
                    e.preventDefault();
                    onFootnoteClick(fnKey);
                  }}
                  title="클릭하여 주석 보기"
                  {...props}
                >
                  {children}
                </a>
              );
            }
            return (
              <a href={href} target="_blank" rel="noreferrer" {...props}>
                {children}
              </a>
            );
          },
        }}
      >
        {processed}
      </ReactMarkdown>
    );
  }
);
