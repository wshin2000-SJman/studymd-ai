import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import {
  Eye,
  Code2,
  Columns2,
  Save,
  Sparkles,
  Download,
  Bookmark,
  X,
  Bold,
  Italic,
  List,
  ListOrdered,
  CheckSquare,
  Quote,
  Code,
  Table,
} from 'lucide-react';
import { extractFootnotes, slugifyHeading } from '../utils/markdown';
import { ErrorBoundary } from './ErrorBoundary';
import type { TocItem } from '../types';

const SANITIZE_SCHEMA = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames || []),
    'details',
    'summary',
    'section',
  ],
  attributes: {
    ...(defaultSchema.attributes || {}),
    details: ['open'],
    a: [
      ...(defaultSchema.attributes?.a || []),
      'dataFootnoteRef',
      'dataFootnoteBackref',
      'ariaDescribedBy',
    ],
    section: ['dataFootnotes', 'className'],
  },
};

const REMARK_PLUGINS = [remarkGfm, remarkBreaks];
const REHYPE_PLUGINS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [
  rehypeRaw,
  [rehypeSanitize, SANITIZE_SCHEMA],
];

interface NoteWorkspaceProps {
  noteName: string;
  content: string;
  isDirty: boolean;
  isSaving: boolean;
  jumpTarget: TocItem | null;
  onChangeContent: (next: string) => void;
  onSave: () => void;
  onAskFollowUp: (selectedText: string) => void;
}

type ViewMode = 'preview' | 'split' | 'edit';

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

export const NoteWorkspace: React.FC<NoteWorkspaceProps> = React.memo(({
  noteName,
  content,
  isDirty,
  isSaving,
  jumpTarget,
  onChangeContent,
  onSave,
  onAskFollowUp,
}) => {
  const [viewMode, setViewMode] = useState<ViewMode>('preview');
  const [selectionPopup, setSelectionPopup] = useState<{
    text: string;
    x: number;
    y: number;
  } | null>(null);
  const [activeFootnote, setActiveFootnote] = useState<{
    key: string;
    body: string;
  } | null>(null);
  const [showTablePicker, setShowTablePicker] = useState(false);
  const [tableHover, setTableHover] = useState<{ rows: number; cols: number }>({
    rows: 3,
    cols: 3,
  });
  const [customRows, setCustomRows] = useState(3);
  const [customCols, setCustomCols] = useState(3);

  const previewRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const contentRef = useRef(content);
  contentRef.current = content;

  const deferredContent = useDeferredValue(content);
  const footnotesMap = useMemo(
    () => extractFootnotes(deferredContent),
    [deferredContent]
  );

  // Handle Ctrl+S
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        onSave();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onSave]);

  // Jump to TOC heading
  useEffect(() => {
    if (!jumpTarget) return;
    if (viewMode === 'preview' || viewMode === 'split') {
      const container = previewRef.current;
      if (container) {
        const el = container.querySelector(`[data-heading-id="${CSS.escape(jumpTarget.id)}"]`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
    }
    if (viewMode === 'edit' || viewMode === 'split') {
      const textarea = editorRef.current;
      if (textarea) {
        const lines = contentRef.current.split('\n');
        let charPos = 0;
        for (let i = 0; i < Math.min(jumpTarget.line - 1, lines.length); i++) {
          charPos += lines[i].length + 1;
        }
        textarea.focus();
        textarea.setSelectionRange(charPos, charPos);
      }
    }
  }, [jumpTarget, viewMode]);

  const handlePreviewMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setSelectionPopup(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text || text.length < 1) {
      setSelectionPopup(null);
      return;
    }
    const container = previewRef.current;
    if (!container || !sel.anchorNode || !container.contains(sel.anchorNode)) {
      setSelectionPopup(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    setSelectionPopup({
      text,
      x: Math.min(window.innerWidth - 180, Math.max(16, rect.left + rect.width / 2)),
      y: Math.max(60, rect.top - 44),
    });
  };

  const handleEditorAskSelection = () => {
    const textarea = editorRef.current;
    if (!textarea) return;
    const selected = content.slice(textarea.selectionStart, textarea.selectionEnd).trim();
    if (!selected) return;
    onAskFollowUp(selected);
  };

  const applyFormat = (
    prefix: string,
    suffix = '',
    placeholder = '텍스트',
    linePrefix = false
  ) => {
    const textarea = editorRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const selected = content.slice(start, end);

    let nextContent: string;
    let nextStart: number;
    let nextEnd: number;

    if (linePrefix) {
      const lineStart = content.lastIndexOf('\n', start - 1) + 1;
      nextContent = content.slice(0, lineStart) + prefix + content.slice(lineStart);
      nextStart = start + prefix.length;
      nextEnd = end + prefix.length;
    } else if (selected) {
      nextContent =
        content.slice(0, start) + prefix + selected + suffix + content.slice(end);
      nextStart = start + prefix.length;
      nextEnd = start + prefix.length + selected.length;
    } else {
      nextContent =
        content.slice(0, start) + prefix + placeholder + suffix + content.slice(end);
      nextStart = start + prefix.length;
      nextEnd = start + prefix.length + placeholder.length;
    }

    onChangeContent(nextContent);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(nextStart, nextEnd);
    });
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const textarea = editorRef.current;
    if (!textarea) return;

    if (e.key === 'Escape') {
      setSelectionPopup(null);
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      applyFormat('**', '**', '굵은 텍스트');
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'i') {
      e.preventDefault();
      applyFormat('*', '*', '기울임 텍스트');
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const next = `${content.slice(0, start)}  ${content.slice(end)}`;
      onChangeContent(next);
      requestAnimationFrame(() => {
        textarea.setSelectionRange(start + 2, start + 2);
      });
      return;
    }

    // Auto-continue Markdown lists on Enter
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      if (start !== end) return;
      const lineStart = content.lastIndexOf('\n', start - 1) + 1;
      const currentLine = content.slice(lineStart, start);

      const taskMatch = currentLine.match(/^(\s*[-*]\s\[[ xX]\]\s)(.*)$/);
      const bulletMatch = currentLine.match(/^(\s*[-*]\s)(.*)$/);
      const numMatch = currentLine.match(/^(\s*)(\d+)\.\s(.*)$/);

      if (taskMatch) {
        e.preventDefault();
        if (!taskMatch[2].trim()) {
          const next = content.slice(0, lineStart) + content.slice(start);
          onChangeContent(next);
          requestAnimationFrame(() => textarea.setSelectionRange(lineStart, lineStart));
        } else {
          const indent = taskMatch[1].replace(/\[[xX]\]/, '[ ]');
          const insert = `\n${indent}`;
          const next = content.slice(0, start) + insert + content.slice(end);
          onChangeContent(next);
          requestAnimationFrame(() =>
            textarea.setSelectionRange(start + insert.length, start + insert.length)
          );
        }
      } else if (bulletMatch) {
        e.preventDefault();
        if (!bulletMatch[2].trim()) {
          const next = content.slice(0, lineStart) + content.slice(start);
          onChangeContent(next);
          requestAnimationFrame(() => textarea.setSelectionRange(lineStart, lineStart));
        } else {
          const insert = `\n${bulletMatch[1]}`;
          const next = content.slice(0, start) + insert + content.slice(end);
          onChangeContent(next);
          requestAnimationFrame(() =>
            textarea.setSelectionRange(start + insert.length, start + insert.length)
          );
        }
      } else if (numMatch) {
        e.preventDefault();
        if (!numMatch[3].trim()) {
          const next = content.slice(0, lineStart) + content.slice(start);
          onChangeContent(next);
          requestAnimationFrame(() => textarea.setSelectionRange(lineStart, lineStart));
        } else {
          const nextNum = parseInt(numMatch[2], 10) + 1;
          const insert = `\n${numMatch[1]}${nextNum}. `;
          const next = content.slice(0, start) + insert + content.slice(end);
          onChangeContent(next);
          requestAnimationFrame(() =>
            textarea.setSelectionRange(start + insert.length, start + insert.length)
          );
        }
      }
    }
  };

  const handleExportMd = () => {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${noteName || 'note'}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const insertMarkdownTable = (rows: number, cols: number) => {
    const safeRows = Math.max(2, Math.min(20, Math.floor(rows) || 3));
    const safeCols = Math.max(1, Math.min(12, Math.floor(cols) || 3));
    const header = `| ${Array.from({ length: safeCols }, (_, i) => `열 ${i + 1}`).join(' | ')} |`;
    const divider = `| ${Array.from({ length: safeCols }, () => ':---').join(' | ')} |`;
    const bodyRows = Array.from(
      { length: safeRows - 1 },
      () => `| ${Array.from({ length: safeCols }, () => '내용').join(' | ')} |`
    );
    const tableMd = `\n${header}\n${divider}\n${bodyRows.join('\n')}\n\n`;

    const textarea = editorRef.current;
    if (!textarea) {
      onChangeContent(`${content.trimEnd()}\n${tableMd}`);
      setShowTablePicker(false);
      return;
    }
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const next = `${content.slice(0, start)}${tableMd}${content.slice(end)}`;
    onChangeContent(next);
    setShowTablePicker(false);
    requestAnimationFrame(() => {
      textarea.focus();
      const cursorPos = start + 3; // inside "열 1"
      textarea.setSelectionRange(cursorPos, cursorPos + 3);
    });
  };

  const toggleTaskCheckbox = (targetIndex: number) => {
    const lines = contentRef.current.split(/\r?\n/);
    let inFence = false;
    let currentIdx = 0;
    let changed = false;

    for (let i = 0; i < lines.length; i++) {
      if (/^\s*(```|~~~)/.test(lines[i])) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      const match = lines[i].match(/^(\s*(?:[-*+]|\d+\.)\s+)\[([ xX])\](.*)$/);
      if (match) {
        if (currentIdx === targetIndex) {
          const nextMark = match[2].toLowerCase() === 'x' ? ' ' : 'x';
          lines[i] = `${match[1]}[${nextMark}]${match[3]}`;
          changed = true;
          break;
        }
        currentIdx += 1;
      }
    }

    if (changed) {
      onChangeContent(lines.join('\n'));
    }
  };

  // Track heading slug duplicates and task checkbox indices per render
  const slugCount: Record<string, number> = {};
  let checkboxRenderIndex = 0;
  const nextHeadingId = (rawChildren: React.ReactNode) => {
    const plain = getTextFromChildren(rawChildren).replace(/\[\^\d+\]/g, '').trim();
    const base = slugifyHeading(plain) || 'heading';
    const count = slugCount[base] || 0;
    slugCount[base] = count + 1;
    return count === 0 ? base : `${base}-${count}`;
  };

  return (
    <section className="relative flex h-full min-w-0 flex-1 flex-col bg-slate-950">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/50 px-4 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-sm font-semibold text-slate-100">
            {noteName || '노트를 선택하세요'}
          </h1>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
            .md
          </span>
          {isDirty && (
            <span className="text-[11px] text-amber-400">● 수정됨</span>
          )}
          {isSaving && (
            <span className="text-[11px] text-indigo-400">저장 중...</span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {/* View mode toggle */}
          <div className="flex items-center rounded-lg border border-slate-800 bg-slate-950 p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('preview')}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                viewMode === 'preview'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Eye className="h-3.5 w-3.5" />
              미리보기
            </button>
            <button
              type="button"
              onClick={() => setViewMode('split')}
              className={`hidden items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition sm:inline-flex ${
                viewMode === 'split'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Columns2 className="h-3.5 w-3.5" />
              분할
            </button>
            <button
              type="button"
              onClick={() => setViewMode('edit')}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                viewMode === 'edit'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Code2 className="h-3.5 w-3.5" />
              편집
            </button>
          </div>

          {(viewMode === 'edit' || viewMode === 'split') && (
            <button
              type="button"
              onClick={handleEditorAskSelection}
              title="편집기에서 드래그한 텍스트로 추가 질문"
              className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-medium text-indigo-300 hover:bg-indigo-500/20"
            >
              <Sparkles className="h-3.5 w-3.5" />
              선택 질문
            </button>
          )}

          <button
            type="button"
            onClick={onSave}
            title="저장 (Ctrl+S)"
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
          >
            <Save className="h-3.5 w-3.5" />
            저장
          </button>

          <button
            type="button"
            onClick={handleExportMd}
            title=".md 파일 다운로드"
            className="rounded-md border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:bg-slate-700"
          >
            <Download className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Hint bar in preview mode */}
      {viewMode !== 'edit' && (
        <div className="flex items-center justify-between border-b border-slate-900 bg-slate-950/80 px-4 py-1 text-[11px] text-slate-500">
          <span>
            💡 궁금한 단어나 문장을 드래그하면 <strong className="text-indigo-400">추가 질문 → 아래 삽입 또는 주석(각주)</strong>으로 바로 반영할 수 있습니다.
          </span>
        </div>
      )}

      {/* Workspace panes */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Markdown Editor */}
        {(viewMode === 'edit' || viewMode === 'split') && (
          <div
            className={`flex h-full flex-col ${
              viewMode === 'split' ? 'w-1/2 border-r border-slate-800' : 'w-full'
            }`}
          >
            {/* Formatting toolbar */}
            <div className="flex flex-wrap items-center gap-0.5 border-b border-slate-800 bg-slate-900/40 px-2.5 py-1 text-slate-400">
              <button
                type="button"
                onClick={() => applyFormat('# ', '', '제목 1', true)}
                title="제목 1 (# )"
                className="rounded px-1.5 py-1 text-[11px] font-bold hover:bg-slate-800 hover:text-slate-100"
              >
                H1
              </button>
              <button
                type="button"
                onClick={() => applyFormat('## ', '', '제목 2', true)}
                title="제목 2 (## )"
                className="rounded px-1.5 py-1 text-[11px] font-bold hover:bg-slate-800 hover:text-slate-100"
              >
                H2
              </button>
              <button
                type="button"
                onClick={() => applyFormat('### ', '', '제목 3', true)}
                title="제목 3 (### )"
                className="rounded px-1.5 py-1 text-[11px] font-bold hover:bg-slate-800 hover:text-slate-100"
              >
                H3
              </button>
              <span className="mx-1 h-3.5 w-px bg-slate-800" />
              <button
                type="button"
                onClick={() => applyFormat('**', '**', '굵은 텍스트')}
                title="굵게 (Ctrl+B)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Bold className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => applyFormat('*', '*', '기울임')}
                title="기울임 (Ctrl+I)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Italic className="h-3.5 w-3.5" />
              </button>
              <span className="mx-1 h-3.5 w-px bg-slate-800" />
              <button
                type="button"
                onClick={() => applyFormat('- ', '', '목록 항목', true)}
                title="글머리 기호 (- 항목)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <List className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => applyFormat('1. ', '', '번호 항목', true)}
                title="번호 목록 (1. 항목)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <ListOrdered className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => applyFormat('- [ ] ', '', '할 일', true)}
                title="체크리스트 (- [ ] )"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <CheckSquare className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => applyFormat('> ', '', '인용문', true)}
                title="인용구 (> )"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Quote className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => applyFormat('\n```\n', '\n```\n', '코드를 입력하세요')}
                title="코드 블록"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Code className="h-3.5 w-3.5" />
              </button>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowTablePicker((v) => !v)}
                  title="표 삽입 (크기 선택)"
                  className={`rounded p-1 hover:bg-slate-800 hover:text-slate-100 ${
                    showTablePicker ? 'bg-slate-800 text-indigo-300' : ''
                  }`}
                >
                  <Table className="h-3.5 w-3.5" />
                </button>
                {showTablePicker && (
                  <div className="absolute left-0 top-full z-40 mt-1.5 w-52 rounded-lg border border-slate-700 bg-slate-900 p-3 shadow-2xl">
                    <div className="mb-2 flex items-center justify-between text-[11px] text-slate-300">
                      <span className="font-medium">표 크기 선택</span>
                      <span className="font-mono text-indigo-300">
                        {tableHover.rows}행 × {tableHover.cols}열
                      </span>
                    </div>
                    <div className="grid grid-cols-6 gap-1">
                      {Array.from({ length: 6 }, (_, rIdx) =>
                        Array.from({ length: 6 }, (_, cIdx) => {
                          const r = rIdx + 1;
                          const c = cIdx + 1;
                          const active = r <= tableHover.rows && c <= tableHover.cols;
                          return (
                            <button
                              key={`${r}-${c}`}
                              type="button"
                              onMouseEnter={() =>
                                setTableHover({ rows: Math.max(2, r), cols: c })
                              }
                              onClick={() => insertMarkdownTable(Math.max(2, r), c)}
                              className={`h-5 w-5 rounded-sm border transition ${
                                active
                                  ? 'border-indigo-400 bg-indigo-500/40'
                                  : 'border-slate-700 bg-slate-950 hover:border-slate-500'
                              }`}
                            />
                          );
                        })
                      )}
                    </div>
                    <div className="mt-2.5 flex items-center gap-1.5 border-t border-slate-800 pt-2 text-[11px]">
                      <input
                        type="number"
                        min={2}
                        max={20}
                        value={customRows}
                        onChange={(e) => setCustomRows(Number(e.target.value))}
                        className="w-12 rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-center text-slate-200 focus:border-indigo-500 focus:outline-none"
                      />
                      <span className="text-slate-500">×</span>
                      <input
                        type="number"
                        min={1}
                        max={12}
                        value={customCols}
                        onChange={(e) => setCustomCols(Number(e.target.value))}
                        className="w-12 rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-center text-slate-200 focus:border-indigo-500 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => insertMarkdownTable(customRows, customCols)}
                        className="ml-auto rounded bg-indigo-600 px-2 py-0.5 font-medium text-white hover:bg-indigo-500"
                      >
                        삽입
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            <textarea
              ref={editorRef}
              value={content}
              onFocus={() => setSelectionPopup(null)}
              onChange={(e) => {
                if (selectionPopup) setSelectionPopup(null);
                onChangeContent(e.target.value);
              }}
              onKeyDown={handleEditorKeyDown}
              spellCheck={false}
              placeholder="# 제목을 입력하고 마크다운으로 공부 내용을 정리해 보세요..."
              className="h-full w-full resize-none bg-slate-950 p-5 font-mono text-sm leading-relaxed text-slate-200 placeholder-slate-600 focus:outline-none"
            />
          </div>
        )}

        {/* Markdown Preview */}
        {(viewMode === 'preview' || viewMode === 'split') && (
          <div
            ref={previewRef}
            onMouseUp={handlePreviewMouseUp}
            onClick={() => {
              const sel = window.getSelection();
              if (!sel || sel.isCollapsed) setSelectionPopup(null);
            }}
            className={`markdown-body h-full overflow-y-auto px-6 py-6 ${
              viewMode === 'split' ? 'w-1/2' : 'w-full'
            }`}
          >
            <article className="prose prose-invert prose-slate mx-auto max-w-3xl prose-headings:scroll-mt-6 prose-a:text-indigo-400 prose-code:rounded prose-code:bg-slate-800 prose-code:px-1 prose-code:py-0.5 prose-code:before:content-none prose-code:after:content-none prose-pre:border prose-pre:border-slate-800 prose-pre:bg-slate-900">
              <ErrorBoundary
                title="마크다운 미리보기 오류"
                description="잘못된 마크다운 또는 HTML 구문으로 미리보기가 중단되었습니다. 편집 모드에서 구문을 수정하면 자동으로 복구됩니다."
                resetKey={deferredContent}
              >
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
                    input: ({ type, checked, disabled: _disabled, ...props }) => {
                      if (type === 'checkbox') {
                        const idx = checkboxRenderIndex++;
                        return (
                          <input
                            type="checkbox"
                            checked={Boolean(checked)}
                            onChange={() => toggleTaskCheckbox(idx)}
                            className="mr-1.5 h-3.5 w-3.5 cursor-pointer rounded border-slate-600 align-middle accent-indigo-500"
                            {...props}
                          />
                        );
                      }
                      return <input type={type} checked={checked} {...props} />;
                    },
                    a: ({ href, children, ...props }) => {
                      const isFnRef =
                        href &&
                        (href.includes('fn-') ||
                          (props as Record<string, unknown>)['data-footnote-ref'] !== undefined);
                      if (isFnRef && href) {
                        const keyMatch = href.match(/fn-(.+)$/);
                        const fnKey = keyMatch ? keyMatch[1] : getTextFromChildren(children).trim();
                        return (
                          <a
                            href={href}
                            onClick={(e) => {
                              e.preventDefault();
                              const body = footnotesMap[fnKey];
                              if (body) {
                                setActiveFootnote({ key: fnKey, body });
                              }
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
                  {deferredContent}
                </ReactMarkdown>
              </ErrorBoundary>
            </article>
          </div>
        )}
      </div>

      {/* Floating selection button */}
      {selectionPopup && (
        <div
          style={{
            position: 'fixed',
            left: `${selectionPopup.x}px`,
            top: `${selectionPopup.y}px`,
            transform: 'translateX(-50%)',
          }}
          className="z-40"
        >
          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const selected = selectionPopup.text;
              setSelectionPopup(null);
              window.getSelection()?.removeAllRanges();
              onAskFollowUp(selected);
            }}
            className="inline-flex items-center gap-1.5 rounded-full border border-indigo-400/50 bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xl shadow-indigo-950/60 transition hover:bg-indigo-500"
          >
            <Sparkles className="h-3.5 w-3.5" />
            이 내용 추가 질문
          </button>
        </div>
      )}

      {/* Footnote popover card */}
      {activeFootnote && (
        <div className="absolute bottom-4 left-1/2 z-30 w-[92%] max-w-xl -translate-x-1/2 rounded-xl border border-indigo-500/40 bg-slate-900/95 p-4 shadow-2xl backdrop-blur">
          <div className="mb-1.5 flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-300">
              <Bookmark className="h-3.5 w-3.5" />
              주석 [^{activeFootnote.key}]
            </div>
            <button
              type="button"
              onClick={() => setActiveFootnote(null)}
              className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="prose prose-invert prose-sm max-w-none text-slate-200">
            <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>{activeFootnote.body}</ReactMarkdown>
          </div>
        </div>
      )}
    </section>
  );
});

NoteWorkspace.displayName = 'NoteWorkspace';
