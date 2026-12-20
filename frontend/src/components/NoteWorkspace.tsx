import React, {
  Suspense,
  lazy,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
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
  Strikethrough,
  Highlighter,
  Link2,
  List,
  ListOrdered,
  CheckSquare,
  Quote,
  Code,
  Terminal,
  Sigma,
  Table,
  ImagePlus,
  Search,
  ChevronUp,
  ChevronDown,
  Replace,
} from 'lucide-react';
import { uploadNoteAsset } from '../api/client';
import { extractFootnotes } from '../utils/markdown';
import { ErrorBoundary } from './ErrorBoundary';
import type { CursorStatus, MarkdownEditorHandle } from './MarkdownEditor';
import { RichMarkdown } from './RichMarkdown';
import type { FollowUpSelection, TocItem } from '../types';

const MarkdownEditor = lazy(() =>
  import('./MarkdownEditor').then((m) => ({ default: m.MarkdownEditor }))
);

interface NoteWorkspaceProps {
  notePath: string | null;
  noteName: string;
  content: string;
  isDirty: boolean;
  isSaving: boolean;
  jumpTarget: TocItem | null;
  onChangeContent: (next: string) => void;
  onSave: () => void;
  onAskFollowUp: (selection: FollowUpSelection) => void;
  onCreateFirstNote?: () => void;
  onNotify?: (message: string) => void;
}

type ViewMode = 'preview' | 'split' | 'edit';

export const NoteWorkspace: React.FC<NoteWorkspaceProps> = React.memo(({
  notePath,
  noteName,
  content,
  isDirty,
  isSaving,
  jumpTarget,
  onChangeContent,
  onSave,
  onAskFollowUp,
  onCreateFirstNote,
  onNotify,
}) => {
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    typeof window !== 'undefined' && window.innerWidth < 640 ? 'preview' : 'split'
  );
  const [selectionPopup, setSelectionPopup] = useState<{
    selection: FollowUpSelection;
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
  const [cursorStatus, setCursorStatus] = useState<CursorStatus>({
    line: 1,
    col: 1,
    selectedChars: 0,
  });
  const [docSearch, setDocSearch] = useState('');
  const [docSearchIndex, setDocSearchIndex] = useState(-1);

  const previewRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<MarkdownEditorHandle | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const tablePickerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef(content);
  const viewModeRef = useRef<ViewMode>(viewMode);
  const syncingPreviewScrollRef = useRef(false);
  contentRef.current = content;
  viewModeRef.current = viewMode;

  // Reset transient note UI state whenever switching notes
  useEffect(() => {
    setSelectionPopup(null);
    setActiveFootnote(null);
    setShowTablePicker(false);
    setDocSearch('');
    setDocSearchIndex(-1);
  }, [notePath]);

  const deferredContent = useDeferredValue(content);
  const [previewContent, setPreviewContent] = useState(content);

  // Debounce heavy Markdown preview re-renders slightly in Split mode so rapid typing stays instant
  useEffect(() => {
    if (viewMode !== 'split') {
      setPreviewContent(content);
      return;
    }
    const timer = setTimeout(() => {
      setPreviewContent(content);
    }, 150);
    return () => clearTimeout(timer);
  }, [content, viewMode]);

  // Reset preview content immediately when switching notes
  useEffect(() => {
    setPreviewContent(contentRef.current);
  }, [notePath]);

  const footnotesMap = useMemo(() => extractFootnotes(deferredContent), [deferredContent]);

  // Document statistics for status bar
  const docStats = useMemo(() => {
    const charsWithSpaces = deferredContent.length;
    const charsNoSpaces = deferredContent.replace(/\s/g, '').length;
    const words = deferredContent.trim() ? deferredContent.trim().split(/\s+/).length : 0;
    const readMinutes = Math.max(1, Math.ceil(charsNoSpaces / 450));
    return { charsWithSpaces, charsNoSpaces, words, readMinutes };
  }, [deferredContent]);

  // Document in-note search matches (uses deferredContent so typing stays smooth)
  const docSearchMatches = useMemo(() => {
    const q = docSearch.trim().toLowerCase();
    if (!q) return [] as number[];
    const lower = deferredContent.toLowerCase();
    const positions: number[] = [];
    let from = 0;
    while (from < lower.length && positions.length < 500) {
      const idx = lower.indexOf(q, from);
      if (idx === -1) break;
      positions.push(idx);
      from = idx + Math.max(1, q.length);
    }
    return positions;
  }, [deferredContent, docSearch]);

  // Sync top search input with CodeMirror 6 highlight query
  useEffect(() => {
    editorRef.current?.setSearchTerm(docSearch.trim());
    setDocSearchIndex(-1);
  }, [docSearch, viewMode]);

  const scrollPreviewToMatch = useCallback((term: string, matchIdx: number) => {
    const container = previewRef.current;
    const q = term.trim().toLowerCase();
    if (!container || !q) return;

    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let current = 0;
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent || '';
      const lower = text.toLowerCase();
      let from = 0;
      while (from < lower.length) {
        const pos = lower.indexOf(q, from);
        if (pos === -1) break;
        if (current === matchIdx) {
          const range = document.createRange();
          range.setStart(node, pos);
          range.setEnd(node, pos + q.length);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          const parentEl = node.parentElement;
          parentEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
        current += 1;
        from = pos + Math.max(1, q.length);
      }
    }
  }, []);

  const handleStepDocSearch = useCallback(
    (direction: 1 | -1) => {
      const total = docSearchMatches.length;
      if (total === 0) return;
      const nextIdx =
        docSearchIndex === -1
          ? direction === 1
            ? 0
            : total - 1
          : (docSearchIndex + direction + total) % total;
      setDocSearchIndex(nextIdx);

      if (viewMode === 'edit' || viewMode === 'split') {
        if (direction === 1) {
          editorRef.current?.findNextMatch();
        } else {
          editorRef.current?.findPrevMatch();
        }
      }
      if (viewMode === 'preview') {
        scrollPreviewToMatch(docSearch, nextIdx);
      }
    },
    [docSearch, docSearchIndex, docSearchMatches.length, scrollPreviewToMatch, viewMode]
  );

  // Global keyboard shortcuts: Ctrl+S, Ctrl+E (cycle view mode), Ctrl+F (in preview), Escape (dismiss popovers)
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        onSave();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        const isNarrow = window.innerWidth < 640;
        setViewMode((prev) => {
          if (isNarrow) return prev === 'preview' ? 'edit' : 'preview';
          return prev === 'preview' ? 'split' : prev === 'split' ? 'edit' : 'preview';
        });
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && viewMode === 'preview') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (e.key === 'Escape') {
        setShowTablePicker(false);
        setActiveFootnote(null);
        setSelectionPopup(null);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onSave, viewMode]);

  // Close table picker on outside click
  useEffect(() => {
    if (!showTablePicker) return;
    const handleOutside = (e: MouseEvent) => {
      if (tablePickerRef.current && !tablePickerRef.current.contains(e.target as Node)) {
        setShowTablePicker(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [showTablePicker]);

  // Jump to TOC heading or search result line (runs only when jumpTarget changes)
  useEffect(() => {
    if (!jumpTarget) return;
    const mode = viewModeRef.current;
    if (mode === 'preview' || mode === 'split') {
      const container = previewRef.current;
      if (container && jumpTarget.id) {
        const el = container.querySelector(`[data-heading-id="${CSS.escape(jumpTarget.id)}"]`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      } else if (jumpTarget.text) {
        const snippet = jumpTarget.text.replace(/^\.\.\.|\.\.\.$/g, '').trim().slice(0, 32);
        if (snippet) scrollPreviewToMatch(snippet, 0);
      }
    }
    if (mode === 'edit' || mode === 'split') {
      editorRef.current?.scrollToLine(jumpTarget.line);
    }
  }, [jumpTarget, scrollPreviewToMatch]);

  // Split-view bidirectional scroll sync
  const handleEditorScrollFraction = useCallback(
    (fraction: number) => {
      if (viewMode !== 'split') return;
      const preview = previewRef.current;
      if (!preview) return;
      const maxScroll = preview.scrollHeight - preview.clientHeight;
      if (maxScroll <= 0) return;
      syncingPreviewScrollRef.current = true;
      preview.scrollTop = fraction * maxScroll;
      requestAnimationFrame(() => {
        syncingPreviewScrollRef.current = false;
      });
    },
    [viewMode]
  );

  const handlePreviewScroll = useCallback(() => {
    if (viewMode !== 'split' || syncingPreviewScrollRef.current) return;
    const preview = previewRef.current;
    if (!preview) return;
    const maxScroll = preview.scrollHeight - preview.clientHeight;
    if (maxScroll <= 0) return;
    editorRef.current?.setScrollFraction(preview.scrollTop / maxScroll);
  }, [viewMode]);

  const handlePreviewMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setSelectionPopup(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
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

    // Capture surrounding text from the containing block for accurate repeated-term matching
    let prefix = '';
    let suffix = '';
    try {
      const startContainer = range.startContainer;
      const endContainer = range.endContainer;
      if (startContainer.nodeType === Node.TEXT_NODE && startContainer.textContent) {
        prefix = startContainer.textContent.slice(Math.max(0, range.startOffset - 40), range.startOffset);
      }
      if (endContainer.nodeType === Node.TEXT_NODE && endContainer.textContent) {
        suffix = endContainer.textContent.slice(range.endOffset, range.endOffset + 40);
      }
    } catch {
      // ignore DOM range extraction errors
    }

    setSelectionPopup({
      selection: { text, prefix, suffix },
      x: Math.min(window.innerWidth - 180, Math.max(16, rect.left + rect.width / 2)),
      y: Math.max(60, rect.top - 44),
    });
  };

  const handleEditorAskSelection = () => {
    const selected = editorRef.current?.getSelectedText() || '';
    if (!selected) {
      onNotify?.('편집기에서 질문할 단어나 문장을 먼저 드래그해 주세요.');
      return;
    }
    onAskFollowUp({ text: selected });
  };

  const handleImageUpload = useCallback(
    async (file: File) => {
      try {
        onNotify?.('이미지 업로드 중...');
        const uploaded = await uploadNoteAsset(file);
        if (editorRef.current) {
          editorRef.current.insertText(`\n${uploaded.markdown}\n`);
        } else {
          onChangeContent(`${contentRef.current.trimEnd()}\n\n${uploaded.markdown}\n`);
        }
        onNotify?.('이미지를 노트에 삽입했습니다.');
      } catch (err) {
        onNotify?.(`이미지 업로드 실패: ${(err as Error).message}`);
      }
    },
    [onChangeContent, onNotify]
  );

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

    if (editorRef.current) {
      editorRef.current.insertText(tableMd, 3, 3);
    } else {
      onChangeContent(`${content.trimEnd()}\n${tableMd}`);
    }
    setShowTablePicker(false);
  };

  const toggleTaskCheckbox = useCallback(
    (targetIndex: number) => {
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
    },
    [onChangeContent]
  );

  const handleFootnoteClick = useCallback(
    (fnKey: string) => {
      const body = footnotesMap[fnKey];
      if (body) {
        setActiveFootnote({ key: fnKey, body });
      }
    },
    [footnotesMap]
  );

  return (
    <section className="relative flex h-full min-w-0 flex-1 flex-col bg-slate-950">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/50 px-4 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-sm font-semibold text-slate-100">
            {noteName || '노트를 선택하세요'}
          </h1>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
            .md
          </span>
          {isDirty && <span className="text-[11px] text-amber-400">● 수정됨</span>}
          {isSaving && <span className="text-[11px] text-indigo-400">저장 중...</span>}
        </div>

        <div className="flex items-center gap-1.5">
          {/* Inline Document Search Box (works in Preview, Split & Edit) */}
          <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950/80 px-2 py-1 focus-within:border-indigo-500/70">
            <Search className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            <input
              ref={searchInputRef}
              type="text"
              value={docSearch}
              onChange={(e) => setDocSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleStepDocSearch(e.shiftKey ? -1 : 1);
                } else if (e.key === 'Escape') {
                  setDocSearch('');
                  searchInputRef.current?.blur();
                }
              }}
              placeholder="문서 내 검색..."
              className={`bg-transparent text-[11px] text-slate-200 placeholder-slate-500 transition-all focus:outline-none ${
                docSearch ? 'w-32 sm:w-40' : 'w-24 focus:w-36 sm:w-32 sm:focus:w-44'
              }`}
            />
            {docSearch && (
              <>
                <span className="shrink-0 font-mono text-[10px] text-slate-400">
                  {docSearchMatches.length > 0
                    ? `${docSearchIndex >= 0 ? Math.min(docSearchIndex + 1, docSearchMatches.length) : 1}/${docSearchMatches.length}`
                    : '0/0'}
                </span>
                <button
                  type="button"
                  onClick={() => handleStepDocSearch(-1)}
                  disabled={docSearchMatches.length === 0}
                  title="이전 일치 (Shift+Enter)"
                  className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-30"
                >
                  <ChevronUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => handleStepDocSearch(1)}
                  disabled={docSearchMatches.length === 0}
                  title="다음 일치 (Enter)"
                  className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-30"
                >
                  <ChevronDown className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => setDocSearch('')}
                  title="검색 지우기"
                  className="rounded p-0.5 text-slate-500 hover:bg-slate-800 hover:text-slate-200"
                >
                  <X className="h-3 w-3" />
                </button>
              </>
            )}
            {(viewMode === 'edit' || viewMode === 'split') && (
              <button
                type="button"
                onClick={() => editorRef.current?.openSearch()}
                title="찾기 및 바꾸기 패널 열기 (Ctrl+H)"
                className="ml-0.5 border-l border-slate-800 pl-1 text-slate-500 hover:text-indigo-300"
              >
                <Replace className="h-3 w-3" />
              </button>
            )}
          </div>

          {/* View mode toggle */}
          <div className="flex items-center rounded-lg border border-slate-800 bg-slate-950 p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('preview')}
              title="미리보기 (Ctrl+E)"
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
              title="분할 보기 (Ctrl+E)"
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
              title="편집 모드 (Ctrl+E)"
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

      {/* Hidden image file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleImageUpload(file);
          e.target.value = '';
        }}
      />

      {/* Workspace panes */}
      {!notePath ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="text-sm font-medium text-slate-300">
            열려 있는 노트가 없습니다.
          </p>
          <p className="text-xs text-slate-500">
            왼쪽 서가에서 노트를 선택하거나 새 노트를 만들어 공부를 시작해 보세요.
          </p>
          {onCreateFirstNote && (
            <button
              type="button"
              onClick={onCreateFirstNote}
              className="mt-1 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500"
            >
              + 새 노트 만들기
            </button>
          )}
        </div>
      ) : (
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* CodeMirror 6 Markdown Editor */}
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
                onClick={() => editorRef.current?.applyFormat('# ', '', '제목 1', true)}
                title="제목 1 (# )"
                className="rounded px-1.5 py-1 text-[11px] font-bold hover:bg-slate-800 hover:text-slate-100"
              >
                H1
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('## ', '', '제목 2', true)}
                title="제목 2 (## )"
                className="rounded px-1.5 py-1 text-[11px] font-bold hover:bg-slate-800 hover:text-slate-100"
              >
                H2
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('### ', '', '제목 3', true)}
                title="제목 3 (### )"
                className="rounded px-1.5 py-1 text-[11px] font-bold hover:bg-slate-800 hover:text-slate-100"
              >
                H3
              </button>
              <span className="mx-1 h-3.5 w-px bg-slate-800" />
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('**', '**', '굵은 텍스트')}
                title="굵게 (Ctrl+B)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Bold className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('*', '*', '기울임')}
                title="기울임 (Ctrl+I)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Italic className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('~~', '~~', '취소선')}
                title="취소선 (Ctrl+Shift+X)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Strikethrough className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('==', '==', '형광펜 강조')}
                title="형광펜 하이라이트 (Ctrl+Shift+H)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Highlighter className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('`', '`', 'code')}
                title="인라인 코드 (Ctrl+`)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Terminal className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('[', '](https://)', '링크 텍스트')}
                title="링크 삽입 (Ctrl+K)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Link2 className="h-3.5 w-3.5" />
              </button>
              <span className="mx-1 h-3.5 w-px bg-slate-800" />
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('- ', '', '목록 항목', true)}
                title="글머리 기호 (- 항목)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <List className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('1. ', '', '번호 항목', true)}
                title="번호 목록 (1. 항목)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <ListOrdered className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('- [ ] ', '', '할 일', true)}
                title="체크리스트 (- [ ] )"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <CheckSquare className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('> ', '', '인용문', true)}
                title="인용구 / 콜아웃 (> [!note])"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Quote className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  editorRef.current?.applyFormat('\n```python\n', '\n```\n', 'print("Hello")')
                }
                title="코드 블록"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Code className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('\n$$\n', '\n$$\n', 'E = mc^2')}
                title="LaTeX 수식 블록 ($$)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Sigma className="h-3.5 w-3.5" />
              </button>

              {/* Visual Table Picker */}
              <div ref={tablePickerRef} className="relative">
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

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                title="이미지 첨부 (또는 Ctrl+V 붙여넣기)"
                className="rounded p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <ImagePlus className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="min-h-0 flex-1">
              <Suspense
                fallback={
                  <div className="flex h-full items-center justify-center text-xs text-slate-500">
                    에디터 로딩 중...
                  </div>
                }
              >
                <MarkdownEditor
                  key={notePath ?? '__empty__'}
                  ref={editorRef}
                  value={content}
                  onChange={onChangeContent}
                  onFocus={() => setSelectionPopup(null)}
                  onCursorChange={setCursorStatus}
                  onScrollFraction={handleEditorScrollFraction}
                  onPasteImage={handleImageUpload}
                />
              </Suspense>
            </div>
          </div>
        )}

        {/* Markdown Preview */}
        {(viewMode === 'preview' || viewMode === 'split') && (
          <div
            ref={previewRef}
            onScroll={handlePreviewScroll}
            onMouseUp={handlePreviewMouseUp}
            onClick={() => {
              const sel = window.getSelection();
              if (!sel || sel.isCollapsed) setSelectionPopup(null);
            }}
            className={`markdown-body h-full overflow-y-auto px-6 py-6 ${
              viewMode === 'split' ? 'w-1/2' : 'w-full'
            }`}
          >
            <article className="prose prose-invert prose-slate mx-auto max-w-3xl prose-headings:scroll-mt-6 prose-a:text-indigo-400 prose-code:rounded prose-code:bg-slate-800 prose-code:px-1 prose-code:py-0.5 prose-code:before:content-none prose-code:after:content-none prose-img:rounded-lg prose-img:border prose-img:border-slate-800">
              <ErrorBoundary
                title="마크다운 미리보기 오류"
                description="잘못된 마크다운 또는 HTML 구문으로 미리보기가 중단되었습니다. 편집 모드에서 구문을 수정하면 자동으로 복구됩니다."
                resetKey={deferredContent}
              >
                <RichMarkdown
                  content={previewContent}
                  enableHeadingIds
                  onToggleCheckbox={toggleTaskCheckbox}
                  onFootnoteClick={handleFootnoteClick}
                />
              </ErrorBoundary>
            </article>
          </div>
        )}
      </div>
      )}

      {/* Bottom Status Bar */}
      <footer className="flex shrink-0 items-center justify-between border-t border-slate-800 bg-slate-900/60 px-4 py-1 text-[11px] text-slate-500">
        <div className="flex items-center gap-3">
          {(viewMode === 'edit' || viewMode === 'split') && (
            <span className="font-mono">
              Ln {cursorStatus.line}, Col {cursorStatus.col}
            </span>
          )}
          {cursorStatus.selectedChars > 0 && (
            <span className="text-indigo-400">선택 {cursorStatus.selectedChars}자</span>
          )}
        </div>
        <div className="flex items-center gap-3">
          <span>{docStats.words.toLocaleString()}단어</span>
          <span>
            {docStats.charsWithSpaces.toLocaleString()}자 (공백 제외{' '}
            {docStats.charsNoSpaces.toLocaleString()}자)
          </span>
          <span>읽기 약 {docStats.readMinutes}분</span>
        </div>
      </footer>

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
              const sel = selectionPopup.selection;
              setSelectionPopup(null);
              window.getSelection()?.removeAllRanges();
              onAskFollowUp(sel);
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
        <div className="absolute bottom-10 left-1/2 z-30 w-[92%] max-w-xl -translate-x-1/2 rounded-xl border border-indigo-500/40 bg-slate-900/95 p-4 shadow-2xl backdrop-blur">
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
            <RichMarkdown content={activeFootnote.body} />
          </div>
        </div>
      )}
    </section>
  );
});
