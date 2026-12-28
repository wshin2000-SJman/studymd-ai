import React, {
  Suspense,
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
  History,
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
  Network,
  Lock,
} from 'lucide-react';
import { BacklinksPopover } from './BacklinksPopover';
import type { Backlink } from '../utils/wikiLink';
import { uploadNoteAsset } from '../api/client';
import { countTextStats, extractFootnotes, findFootnote, toggleTaskAtLine } from '../utils/markdown';
import {
  applyChanges,
  moveDropSpotChanges,
  removeDropSpotChanges,
  toggleDropSpotModeChanges,
  type TextChange,
} from '../utils/dropSpot';
import { mapOffset, type PreviewDropTarget } from '../utils/previewDrop';
import { selectionToSourceRange } from '../utils/selectionSource';
import { ErrorBoundary } from './ErrorBoundary';
import { lazyWithRetry } from '../utils/lazyWithRetry';
import type { CursorStatus, MarkdownEditorHandle } from './MarkdownEditor';
import { RichMarkdown } from './RichMarkdown';
import logo from '../assets/logo-192.png';
import type { FollowUpSelection, TocItem } from '../types';
import { t } from '../i18n/index.ts';
import { useT } from '../i18n/useT.ts';

const MarkdownEditor = lazyWithRetry(() =>
  import('./MarkdownEditor').then((m) => ({ default: m.MarkdownEditor }))
);

/** Lets the next render import the editor again after its code failed to load. */
export function retryEditorLoad(): void {
  MarkdownEditor.retryAfterFailure();
}

interface NoteWorkspaceProps {
  notePath: string | null;
  /** Changes only when a different note is opened (not on rename/move). */
  editorKey: number;
  /** Short notice when the note isn't saved (failed / paused), else null. */
  saveProblem?: string | null;
  /** The note's file is read-only: the editor allows no change and says so. */
  readOnly?: boolean;
  /** Briefly no typing (the app is keeping or reloading the note's text). */
  editLocked?: boolean;
  noteName: string;
  content: string;
  isDirty: boolean;
  isSaving: boolean;
  jumpTarget: TocItem | null;
  /** Headings of `tocSource` (the app's deferred copy of the note). */
  toc: TocItem[];
  tocSource: string;
  onChangeContent: (next: string) => void;
  onSave: () => void;
  onAskFollowUp: (selection: FollowUpSelection) => void;
  onCreateFirstNote?: () => void;
  onNotify?: (message: string) => void;
  /** Settings › Extra features › links is on. */
  wikiLinks?: boolean;
  /** Opens (or offers to create) the note a [[link]] in the preview points to. */
  onOpenWikiLink?: (target: string) => void;
  /** An ordinary Markdown link to another note was clicked in the preview. */
  onOpenNoteLink?: (href: string) => void;
  /** Every note path, for the editor's `[[` autocomplete. */
  notePaths?: readonly string[];
  /** Notes linking to this one; null when the links feature is off (no top-bar buttons). */
  backlinks?: Backlink[] | null;
  backlinksTruncated?: boolean;
  onOpenBacklink?: (link: Backlink) => void;
  onOpenGraph?: () => void;
  /** Fetch the links again (the popover was opened). */
  onReloadLinks?: () => void;
  /** Plugins' top bar slot (a stable element owned by App), shown next to the link buttons. */
  pluginSlot?: HTMLElement;
  /** Opens "Previous versions" of the open note. */
  onOpenHistory?: () => void;
}

type ViewMode = 'preview' | 'split' | 'edit';

export const NoteWorkspace: React.FC<NoteWorkspaceProps> = React.memo(({
  notePath,
  editorKey,
  saveProblem = null,
  readOnly = false,
  editLocked = false,
  noteName,
  content,
  isDirty,
  isSaving,
  jumpTarget,
  toc,
  tocSource,
  onChangeContent,
  onSave,
  onAskFollowUp,
  onCreateFirstNote,
  onNotify,
  wikiLinks = false,
  onOpenWikiLink,
  onOpenNoteLink,
  notePaths,
  backlinks = null,
  backlinksTruncated = false,
  onOpenBacklink,
  onOpenGraph,
  onReloadLinks,
  pluginSlot,
  onOpenHistory,
}) => {
  const tr = useT();
  // The slot element lives in App; move it in here while this top bar is shown.
  const attachPluginSlot = useCallback(
    (el: HTMLSpanElement | null) => {
      if (el && pluginSlot) el.appendChild(pluginSlot);
      else pluginSlot?.remove();
    },
    [pluginSlot]
  );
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
  const editorKeyRef = useRef(editorKey);
  const pendingJumpRef = useRef<TocItem | null>(null);
  contentRef.current = content;
  viewModeRef.current = viewMode;
  editorKeyRef.current = editorKey;

  // Reset transient note UI state whenever switching notes (not on rename)
  useEffect(() => {
    setSelectionPopup(null);
    setActiveFootnote(null);
    setShowTablePicker(false);
    setDocSearch('');
    setDocSearchIndex(-1);
  }, [editorKey]);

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
  }, [editorKey]);

  const footnotesMap = useMemo(() => extractFootnotes(deferredContent), [deferredContent]);

  // Document statistics for status bar
  const docStats = useMemo(() => {
    const charsWithSpaces = deferredContent.length;
    const { charsNoSpaces, words } = countTextStats(deferredContent);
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

  const openReplace = useCallback(() => {
    if (viewModeRef.current === 'preview') {
      setViewMode(window.innerWidth < 640 ? 'edit' : 'split');
      // The editor stays mounted (hidden) so it can open right after the layout change.
      requestAnimationFrame(() => requestAnimationFrame(() => editorRef.current?.openReplace()));
    } else {
      editorRef.current?.openReplace();
    }
  }, []);

  // Global keyboard shortcuts: Ctrl+S, Ctrl+E (cycle view mode), Ctrl+F / Ctrl+H, Escape (dismiss popovers)
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return; // Korean IME is composing
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && !e.altKey && key === 's') {
        e.preventDefault();
        onSave();
        return;
      }
      // Other shortcuts don't apply while a dialog is open.
      if (document.querySelector('[aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      const inEditor = Boolean(target?.closest?.('.cm-editor'));
      if (mod && !e.altKey && !e.shiftKey && key === 'e') {
        e.preventDefault();
        const isNarrow = window.innerWidth < 640;
        setViewMode((prev) => {
          if (isNarrow) return prev === 'preview' ? 'edit' : 'preview';
          return prev === 'preview' ? 'split' : prev === 'split' ? 'edit' : 'preview';
        });
      } else if (mod && !e.altKey && !e.shiftKey && key === 'f' && !inEditor) {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (mod && !e.altKey && !e.shiftKey && key === 'h' && !inEditor) {
        e.preventDefault();
        openReplace();
      } else if (e.key === 'Escape') {
        setShowTablePicker(false);
        setActiveFootnote(null);
        setSelectionPopup(null);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onSave, openReplace]);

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

  // Jump to TOC heading or search result line. The preview part waits until
  // the preview shows the current note (after a note switch it is a step behind).
  const runPendingJump = useCallback(() => {
    const target = pendingJumpRef.current;
    if (!target) return;
    const mode = viewModeRef.current;
    if (mode === 'edit') {
      pendingJumpRef.current = null;
      return;
    }
    const container = previewRef.current;
    if (!container) return;
    pendingJumpRef.current = null;
    if (target.id) {
      const el = container.querySelector(`[data-heading-id="${CSS.escape(target.id)}"]`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (target.text) {
      const snippet = target.text.replace(/^\.\.\.|\.\.\.$/g, '').trim().slice(0, 32);
      if (snippet) scrollPreviewToMatch(snippet, 0);
    }
  }, [scrollPreviewToMatch]);

  useEffect(() => {
    if (!jumpTarget) return;
    const mode = viewModeRef.current;
    if (mode === 'edit' || mode === 'split') {
      editorRef.current?.scrollToLine(jumpTarget.line);
    }
    pendingJumpRef.current = jumpTarget;
    if (previewContent === contentRef.current) {
      requestAnimationFrame(runPendingJump);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTarget]);

  useEffect(() => {
    if (!pendingJumpRef.current || previewContent !== content) return;
    const id = requestAnimationFrame(runPendingJump);
    return () => cancelAnimationFrame(id);
  }, [previewContent, content, viewMode, runPendingJump]);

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

    const selection: FollowUpSelection = { text, prefix, suffix };
    try {
      const mapped = selectionToSourceRange(range, container, previewContent, selection);
      if (mapped) {
        selection.start = mapped.start;
        selection.end = mapped.end;
        selection.sourceSlice = previewContent.slice(mapped.start, mapped.end);
      }
    } catch {
      // fall back to text search
    }

    setSelectionPopup({
      selection,
      x: Math.min(window.innerWidth - 180, Math.max(16, rect.left + rect.width / 2)),
      y: Math.max(60, rect.top - 44),
    });
  };

  const handleEditorAskSelection = () => {
    const sel = editorRef.current?.getSelectionRange();
    if (!sel) {
      onNotify?.(t().wsSelectInEditorFirst);
      return;
    }
    const doc = contentRef.current;
    onAskFollowUp({
      text: sel.text,
      start: sel.from,
      end: sel.to,
      sourceSlice: doc.slice(sel.from, sel.to),
      prefix: doc.slice(Math.max(0, sel.from - 40), sel.from),
      suffix: doc.slice(sel.to, sel.to + 40),
    });
  };

  const handleImageUpload = useCallback(
    async (file: File) => {
      const startedFor = editorKeyRef.current;
      try {
        onNotify?.(t().wsUploadingImage);
        const uploaded = await uploadNoteAsset(file);
        if (editorKeyRef.current !== startedFor) {
          // The user opened another note while uploading: don't put it in the wrong note.
          let copied = false;
          try {
            await navigator.clipboard.writeText(uploaded.markdown);
            copied = true;
          } catch {
            // clipboard may be blocked
          }
          onNotify?.(
            copied
              ? t().wsImageNotInsertedCopied
              : t().wsImageNotInserted(uploaded.markdown)
          );
          return;
        }
        if (editorRef.current) {
          editorRef.current.insertText(`\n${uploaded.markdown}\n`);
        } else {
          onChangeContent(`${contentRef.current.trimEnd()}\n\n${uploaded.markdown}\n`);
        }
        onNotify?.(t().wsImageInserted);
      } catch (err) {
        onNotify?.(t().wsImageUploadFailed((err as Error).message));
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
    const header = `| ${Array.from({ length: safeCols }, (_, i) => t().wsTableCol(i + 1)).join(' | ')} |`;
    const divider = `| ${Array.from({ length: safeCols }, () => ':---').join(' | ')} |`;
    const bodyRows = Array.from(
      { length: safeRows - 1 },
      () => `| ${Array.from({ length: safeCols }, () => t().wsTableCell).join(' | ')} |`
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
    (line: number) => {
      const next = toggleTaskAtLine(contentRef.current, line);
      if (next !== null) {
        onChangeContent(next);
      } else {
        onNotify?.(t().wsCheckboxNotFound);
      }
    },
    [onChangeContent, onNotify]
  );

  // Preview pin. Stable callbacks (sameRender). Dropped places are source offsets into the text
  // the preview drew; when the (debounced, split view) preview lags behind typing, they are moved to
  // the same place in the newer text. While the editor is locked nothing is written.
  const previewContentRef = useRef(previewContent);
  previewContentRef.current = previewContent;
  const editLockedRef = useRef(editLocked);
  editLockedRef.current = editLocked;
  const applyDropSpotEdit = useCallback(
    (changesFor: (md: string) => TextChange[]) => {
      if (editLockedRef.current) {
        onNotify?.(t().dropSpotBusy);
        return;
      }
      const md = contentRef.current;
      const changes = changesFor(md);
      if (!changes.length) return;
      onChangeContent(applyChanges(md, changes));
    },
    [onChangeContent, onNotify]
  );
  const moveDropSpot = useCallback(
    (target: PreviewDropTarget) => {
      // A drop onto the pin's own place changes nothing (moveDropSpotChanges).
      applyDropSpotEdit((md) =>
        moveDropSpotChanges(md, target.kind === 'top' ? 'top' : mapOffset(previewContentRef.current, md, target.offset))
      );
    },
    [applyDropSpotEdit]
  );
  const resetDropSpot = useCallback(() => applyDropSpotEdit(removeDropSpotChanges), [applyDropSpotEdit]);
  const toggleDropSpotMode = useCallback(() => applyDropSpotEdit(toggleDropSpotModeChanges), [applyDropSpotEdit]);

  // Read the footnotes through a ref: a new callback on every keystroke would make
  // the preview (memoised on this prop) parse the whole note again while typing.
  const footnotesMapRef = useRef(footnotesMap);
  footnotesMapRef.current = footnotesMap;
  const handleFootnoteClick = useCallback((fnKey: string) => {
    const found = findFootnote(footnotesMapRef.current, fnKey);
    if (!found) return false;
    setActiveFootnote(found);
    return true;
  }, []);

  return (
    <section className="relative flex h-full min-w-0 flex-1 flex-col bg-slate-950">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/50 px-4 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-sm font-semibold text-slate-100">
            {noteName || tr.wsNoNoteTitle}
          </h1>
          <span className="rounded-sm bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
            .md
          </span>
          {isDirty && <span className="text-[11px] text-amber-400">{tr.wsModified}</span>}
          {isSaving && <span className="text-[11px] text-indigo-400">{tr.saving}</span>}
          {saveProblem && !isSaving && isDirty && (
            <span className="text-[11px] text-rose-400">{saveProblem}</span>
          )}
          {readOnly && notePath && (
            <span
              data-testid="read-only-notice"
              title={tr.readOnlyNotice}
              aria-label={tr.readOnlyNotice}
              className="flex shrink-0 cursor-help items-center gap-1 rounded-sm bg-slate-800 px-1.5 py-0.5 text-[11px] text-amber-400"
            >
              <Lock className="h-3 w-3" aria-hidden="true" />
              {tr.readOnlyBadge}
            </span>
          )}
          {backlinks && notePath && (
            <ErrorBoundary fallback={() => null} resetKey={notePath}>
              <div className="flex shrink-0 items-center gap-1">
                <BacklinksPopover
                  backlinks={backlinks}
                  truncated={backlinksTruncated}
                  onOpen={(b) => onOpenBacklink?.(b)}
                  onOpenPopover={() => onReloadLinks?.()}
                />
                <button
                  type="button"
                  onClick={() => onOpenGraph?.()}
                  title={tr.graphButtonTitle}
                  className="flex items-center gap-1 rounded-md border border-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300 hover:border-slate-600 hover:text-slate-100"
                >
                  <Network className="h-3.5 w-3.5" />
                  {tr.graphButton}
                </button>
              </div>
            </ErrorBoundary>
          )}
          {pluginSlot && <span ref={attachPluginSlot} className="contents" />}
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
              placeholder={tr.wsSearchPh}
              className={`bg-transparent text-[11px] text-slate-200 placeholder:text-slate-500 transition-all focus:outline-hidden ${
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
                  title={tr.wsPrevMatch}
                  className="rounded-sm p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-30"
                >
                  <ChevronUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => handleStepDocSearch(1)}
                  disabled={docSearchMatches.length === 0}
                  title={tr.wsNextMatch}
                  className="rounded-sm p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-30"
                >
                  <ChevronDown className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => setDocSearch('')}
                  title={tr.wsClearSearch}
                  className="rounded-sm p-0.5 text-slate-500 hover:bg-slate-800 hover:text-slate-200"
                >
                  <X className="h-3 w-3" />
                </button>
              </>
            )}
            {(viewMode === 'edit' || viewMode === 'split') && (
              <button
                type="button"
                onClick={openReplace}
                title={tr.wsOpenReplace}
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
              title={tr.wsPreviewTitle}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                viewMode === 'preview'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Eye className="h-3.5 w-3.5" />
              {tr.wsPreview}
            </button>
            <button
              type="button"
              onClick={() => setViewMode('split')}
              title={tr.wsSplitTitle}
              className={`hidden items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition sm:inline-flex ${
                viewMode === 'split'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Columns2 className="h-3.5 w-3.5" />
              {tr.wsSplit}
            </button>
            <button
              type="button"
              onClick={() => setViewMode('edit')}
              title={tr.wsEditTitle}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                viewMode === 'edit'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Code2 className="h-3.5 w-3.5" />
              {tr.wsEdit}
            </button>
          </div>

          {(viewMode === 'edit' || viewMode === 'split') && (
            <button
              type="button"
              onClick={handleEditorAskSelection}
              title={tr.wsAskSelectionTitle}
              className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-medium text-indigo-300 hover:bg-indigo-500/20"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {tr.wsAskSelection}
            </button>
          )}

          <button
            type="button"
            onClick={onSave}
            title={tr.wsSaveTitle}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
          >
            <Save className="h-3.5 w-3.5" />
            {tr.wsSave}
          </button>

          {notePath && onOpenHistory && (
            <button
              type="button"
              data-testid="open-history"
              onClick={onOpenHistory}
              title={tr.historyButtonTitle}
              aria-label={tr.historyButton}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-700"
            >
              <History className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">{tr.historyButton}</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleExportMd}
            title={tr.wsDownloadTitle}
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
            {tr.wsNoNoteOpen}
          </p>
          <p className="text-xs text-slate-500">
            {tr.wsNoNoteHint}
          </p>
          {onCreateFirstNote && (
            <button
              type="button"
              onClick={onCreateFirstNote}
              className="mt-1 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500"
            >
              {tr.wsCreateFirstNote}
            </button>
          )}
        </div>
      ) : (
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* CodeMirror 6 Markdown Editor */}
        {/* Kept mounted in every view mode (hidden in preview) so undo history survives */}
        <div
            className={`h-full flex-col ${
              viewMode === 'preview'
                ? 'hidden'
                : viewMode === 'split'
                  ? 'flex w-1/2 border-r border-slate-800'
                  : 'flex w-full'
            }`}
          >
            {/* Formatting toolbar */}
            <div className="flex flex-wrap items-center gap-0.5 border-b border-slate-800 bg-slate-900/40 px-2.5 py-1 text-slate-400">
              <button
                type="button"
                onClick={() => editorRef.current?.placeDropSpot()}
                title={tr.dropSpotPlaceTitle}
                className="flex items-center gap-1 rounded-sm px-1.5 py-1 text-[11px] hover:bg-slate-800 hover:text-slate-100"
              >
                <img
                  src={logo}
                  alt=""
                  draggable={false}
                  className="h-4 w-4 rounded-full object-cover"
                  style={{ objectPosition: '50% 15%' }}
                />
                {tr.dropSpotPlace}
              </button>
              <span className="mx-1 h-3.5 w-px bg-slate-800" />
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('# ', '', tr.wsHeading1, true)}
                title={tr.wsHeading1Title}
                className="rounded-sm px-1.5 py-1 text-[11px] font-bold hover:bg-slate-800 hover:text-slate-100"
              >
                H1
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('## ', '', tr.wsHeading2, true)}
                title={tr.wsHeading2Title}
                className="rounded-sm px-1.5 py-1 text-[11px] font-bold hover:bg-slate-800 hover:text-slate-100"
              >
                H2
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('### ', '', tr.wsHeading3, true)}
                title={tr.wsHeading3Title}
                className="rounded-sm px-1.5 py-1 text-[11px] font-bold hover:bg-slate-800 hover:text-slate-100"
              >
                H3
              </button>
              <span className="mx-1 h-3.5 w-px bg-slate-800" />
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('**', '**', tr.editorBoldText)}
                title={tr.wsBoldTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Bold className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('*', '*', tr.editorItalicText)}
                title={tr.wsItalicTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Italic className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('~~', '~~', tr.editorStrikeText)}
                title={tr.wsStrikeTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Strikethrough className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('==', '==', tr.editorHighlightText)}
                title={tr.wsHighlightTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Highlighter className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('`', '`', 'code')}
                title={tr.wsInlineCodeTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Terminal className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('[', '](https://)', tr.editorLinkText)}
                title={tr.wsLinkTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Link2 className="h-3.5 w-3.5" />
              </button>
              <span className="mx-1 h-3.5 w-px bg-slate-800" />
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('- ', '', tr.wsListItem, true)}
                title={tr.wsBulletTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <List className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('1. ', '', tr.wsNumberedItem, true)}
                title={tr.wsNumberedTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <ListOrdered className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('- [ ] ', '', tr.wsTodo, true)}
                title={tr.wsChecklistTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <CheckSquare className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('> ', '', tr.wsQuote, true)}
                title={tr.wsQuoteTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Quote className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  editorRef.current?.applyFormat('\n```python\n', '\n```\n', 'print("Hello")')
                }
                title={tr.wsCodeBlockTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Code className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => editorRef.current?.applyFormat('\n$$\n', '\n$$\n', 'E = mc^2')}
                title={tr.wsLatexTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <Sigma className="h-3.5 w-3.5" />
              </button>

              {/* Visual Table Picker */}
              <div ref={tablePickerRef} className="relative">
                <button
                  type="button"
                  onClick={() => setShowTablePicker((v) => !v)}
                  title={tr.wsTableTitle}
                  className={`rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100 ${
                    showTablePicker ? 'bg-slate-800 text-indigo-300' : ''
                  }`}
                >
                  <Table className="h-3.5 w-3.5" />
                </button>
                {showTablePicker && (
                  <div className="absolute left-0 top-full z-40 mt-1.5 w-52 rounded-lg border border-slate-700 bg-slate-900 p-3 shadow-2xl">
                    <div className="mb-2 flex items-center justify-between text-[11px] text-slate-300">
                      <span className="font-medium">{tr.wsTablePick}</span>
                      <span className="font-mono text-indigo-300">
                        {tr.wsTableSize(tableHover.rows, tableHover.cols)}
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
                              className={`h-5 w-5 rounded-xs border transition ${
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
                        className="w-12 rounded-sm border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-center text-slate-200 focus:border-indigo-500 focus:outline-hidden"
                      />
                      <span className="text-slate-500">×</span>
                      <input
                        type="number"
                        min={1}
                        max={12}
                        value={customCols}
                        onChange={(e) => setCustomCols(Number(e.target.value))}
                        className="w-12 rounded-sm border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-center text-slate-200 focus:border-indigo-500 focus:outline-hidden"
                      />
                      <button
                        type="button"
                        onClick={() => insertMarkdownTable(customRows, customCols)}
                        className="ml-auto rounded-sm bg-indigo-600 px-2 py-0.5 font-medium text-white hover:bg-indigo-500"
                      >
                        {tr.wsInsert}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                title={tr.wsImageTitle}
                className="rounded-sm p-1 hover:bg-slate-800 hover:text-slate-100"
              >
                <ImagePlus className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="min-h-0 flex-1">
              <Suspense
                fallback={
                  <div className="flex h-full items-center justify-center text-xs text-slate-500">
                    {tr.wsEditorLoading}
                  </div>
                }
              >
                <MarkdownEditor
                  key={editorKey}
                  ref={editorRef}
                  value={content}
                  onChange={onChangeContent}
                  onFocus={() => setSelectionPopup(null)}
                  onCursorChange={setCursorStatus}
                  onScrollFraction={handleEditorScrollFraction}
                  onPasteImage={handleImageUpload}
                  wikiLinks={wikiLinks}
                  notePaths={notePaths}
                  currentPath={notePath}
                  readOnly={readOnly || editLocked}
                />
              </Suspense>
            </div>
          </div>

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
            <article className="prose prose-invert prose-slate mx-auto max-w-3xl prose-headings:scroll-mt-6 prose-a:text-indigo-400 prose-code:rounded-sm prose-code:bg-slate-800 prose-code:px-1 prose-code:py-0.5 prose-code:before:content-none prose-code:after:content-none prose-img:rounded-lg prose-img:border prose-img:border-slate-800">
              <ErrorBoundary
                title={tr.wsPreviewErrorTitle}
                description={tr.wsPreviewErrorDesc}
                resetKey={deferredContent}
              >
                <RichMarkdown
                  content={previewContent}
                  toc={toc}
                  tocSource={tocSource}
                  enableHeadingIds
                  sourcePositions
                  onToggleCheckbox={toggleTaskCheckbox}
                  onFootnoteClick={handleFootnoteClick}
                  wikiLinks={wikiLinks}
                  onWikiLinkClick={onOpenWikiLink}
                  onNoteLinkClick={onOpenNoteLink}
                  showVirtualDropSpot={!readOnly}
                  onMoveDropSpot={readOnly ? undefined : moveDropSpot}
                  onResetDropSpot={readOnly ? undefined : resetDropSpot}
                  onToggleDropSpotMode={readOnly ? undefined : toggleDropSpotMode}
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
            <span className="text-indigo-400">{tr.wsSelectedChars(cursorStatus.selectedChars)}</span>
          )}
        </div>
        <div className="flex items-center gap-3">
          <span>{tr.wsWords(docStats.words)}</span>
          <span>
            {tr.wsChars(docStats.charsWithSpaces, docStats.charsNoSpaces)}
          </span>
          <span>{tr.wsReadMinutes(docStats.readMinutes)}</span>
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
            {tr.askAboutThis}
          </button>
        </div>
      )}

      {/* Footnote popover card */}
      {activeFootnote && (
        <div className="absolute bottom-10 left-1/2 z-30 w-[92%] max-w-xl -translate-x-1/2 rounded-xl border border-indigo-500/40 bg-slate-900/95 p-4 shadow-2xl backdrop-blur">
          <div className="mb-1.5 flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-300">
              <Bookmark className="h-3.5 w-3.5" />
              {tr.wsFootnote(activeFootnote.key)}
            </div>
            <button
              type="button"
              onClick={() => setActiveFootnote(null)}
              className="rounded-sm p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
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
