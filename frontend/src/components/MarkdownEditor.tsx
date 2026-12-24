import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react';
import { Annotation, Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  placeholder as cmPlaceholder,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo as cmRedo,
  undo as cmUndo,
} from '@codemirror/commands';
import {
  markdown,
  markdownLanguage,
} from '@codemirror/lang-markdown';
import {
  HighlightStyle,
  syntaxHighlighting,
  foldGutter,
  foldKeymap,
  bracketMatching,
} from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import {
  search,
  searchKeymap,
  openSearchPanel,
  highlightSelectionMatches,
  SearchQuery,
  setSearchQuery,
  findNext,
  findPrevious,
} from '@codemirror/search';
import { tags as t } from '@lezer/highlight';
import { getLang, t as tr, type Lang } from '../i18n/index.ts';
import { useLang } from '../i18n/useT.ts';
import { dropSpotExtension } from './dropSpotWidget.ts';
import { DROP_SPOT_MARK, placeDropSpotChanges } from '../utils/dropSpot.ts';
import { wikiLinkCompletion } from './wikiLinkCompletion.ts';
import { minimalChange } from '../utils/noteSafety.ts';

const NO_PATHS: readonly string[] = [];

export interface CursorStatus {
  line: number;
  col: number;
  selectedChars: number;
}

export interface MarkdownEditorHandle {
  applyFormat: (
    prefix: string,
    suffix?: string,
    placeholderText?: string,
    linePrefix?: boolean
  ) => void;
  insertText: (text: string, selectOffset?: number, selectLength?: number) => void;
  scrollToLine: (lineNumber: number) => void;
  getSelectedText: () => string;
  /** Current selection (trimmed) with its exact offsets in the document. */
  getSelectionRange: () => { from: number; to: number; text: string } | null;
  /** Put the drop spot at the cursor (moves it if one already exists). One undo step. */
  placeDropSpot: () => void;
  openSearch: () => void;
  /** Opens the find & replace panel with the replace field focused. */
  openReplace: () => void;
  setSearchTerm: (term: string) => void;
  findNextMatch: () => void;
  findPrevMatch: () => void;
  setScrollFraction: (fraction: number) => void;
  focus: () => void;
  /** The whole text and the main selection (phone toolbar). */
  getEditState: () => { text: string; sel: { from: number; to: number } } | null;
  /** Replaces the text with `text` as one undoable change (only the difference) and selects `sel`. */
  applyEdit: (text: string, sel: { from: number; to: number }) => void;
  undo: () => void;
  redo: () => void;
}

interface MarkdownEditorProps {
  value: string;
  onChange: (next: string) => void;
  onFocus?: () => void;
  onCursorChange?: (status: CursorStatus) => void;
  onScrollFraction?: (fraction: number) => void;
  onPasteImage?: (file: File) => Promise<void>;
  /** `[[` autocomplete of note names (Settings › Extra features › links). */
  wikiLinks?: boolean;
  /** Every note path; read on each completion, so a new list never reconfigures the editor. */
  notePaths?: readonly string[];
  /** The open note, left out of the completion and used for same-folder order. */
  currentPath?: string | null;
  /** The note's file is read-only: show it, but allow no change. */
  readOnly?: boolean;
  /** Drop spot pin in the editor (desktop default on; the phone turns it off). Read once. */
  dropSpot?: boolean;
}

const markdownHighlightStyle = HighlightStyle.define([
  { tag: t.heading1, fontSize: '1.35em', fontWeight: '700', color: 'rgb(var(--c-slate-100))' },
  { tag: t.heading2, fontSize: '1.2em', fontWeight: '700', color: 'rgb(var(--c-slate-100))' },
  { tag: t.heading3, fontSize: '1.1em', fontWeight: '600', color: 'rgb(var(--c-slate-100))' },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: '600', color: 'rgb(var(--c-slate-200))' },
  { tag: t.strong, fontWeight: '700', color: 'rgb(var(--c-slate-100))' },
  { tag: t.emphasis, fontStyle: 'italic', color: 'rgb(var(--c-slate-200))' },
  { tag: t.strikethrough, textDecoration: 'line-through', color: 'rgb(var(--c-slate-500))' },
  { tag: [t.link, t.url], color: 'rgb(var(--c-accent-400))', textDecoration: 'underline' },
  { tag: t.monospace, color: 'rgb(var(--c-accent-300))', fontFamily: '"D2Coding", monospace' },
  { tag: t.quote, color: 'rgb(var(--c-slate-400))', fontStyle: 'italic' },
  { tag: [t.processingInstruction, t.meta, t.punctuation], color: 'rgb(var(--c-slate-500))' },
  { tag: t.keyword, color: 'rgb(var(--c-accent-400))' },
  { tag: t.string, color: '#34d399' },
  { tag: t.comment, color: 'rgb(var(--c-slate-500))', fontStyle: 'italic' },
  { tag: t.number, color: '#fbbf24' },
]);

// CodeMirror's built-in search panel is English; Korean gets these phrases, English keeps the defaults.
const KOREAN_PHRASES = {
  Find: '찾기',
  Replace: '바꾸기',
  next: '다음',
  previous: '이전',
  all: '모두 선택',
  'match case': '대소문자 구분',
  'by word': '단어 단위',
  regexp: '정규식',
  replace: '바꾸기',
  'replace all': '모두 바꾸기',
  close: '닫기',
  'current match': '현재 일치',
  'replaced $ matches': '$개 바꿈',
  'replaced match on line $': '$번 줄에서 바꿈',
  'on line': '줄:',
  'Go to line': '줄로 이동',
  go: '이동',
  'Folded lines': '접힌 줄',
  'Unfolded lines': '펼쳐진 줄',
  'Fold line': '접기',
  'Unfold line': '펼치기',
};

function searchPhrases(lang: Lang) {
  return EditorState.phrases.of(lang === 'ko' ? KOREAN_PHRASES : {});
}

const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'rgb(var(--c-slate-950))',
    color: 'rgb(var(--c-slate-200))',
    fontSize: '14px',
    isolation: 'isolate',
    position: 'relative',
    zIndex: '0',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: '"D2Coding", monospace',
    lineHeight: '1.7',
    padding: '12px 0',
  },
  '.cm-content': {
    padding: '4px 18px 80px 8px',
    caretColor: 'rgb(var(--c-accent-400))',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'rgb(var(--c-accent-400))',
    borderLeftWidth: '2px',
  },
  '.cm-gutters': {
    backgroundColor: 'rgb(var(--c-slate-950))',
    color: 'rgb(var(--c-slate-600))',
    borderRight: '1px solid rgb(var(--c-slate-800) / 0.6)',
    paddingRight: '4px',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'rgb(var(--c-slate-900) / 0.7)',
    color: 'rgb(var(--c-slate-300))',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgb(var(--c-slate-900) / 0.45)',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'rgb(var(--c-accent-500) / 0.3)',
  },
  '.cm-panels': {
    backgroundColor: 'rgb(var(--c-slate-900))',
    color: 'rgb(var(--c-slate-200))',
    borderTop: '1px solid rgb(var(--c-slate-800))',
    zIndex: '10',
  },
  '.cm-searchMatch': {
    backgroundColor: 'rgb(var(--c-accent-500) / 0.35)',
    outline: '1px solid rgb(var(--c-accent-400) / 0.6)',
  },
  '.cm-textfield': {
    backgroundColor: 'rgb(var(--c-slate-950))',
    color: 'rgb(var(--c-slate-100))',
    border: '1px solid rgb(var(--c-slate-700))',
    borderRadius: '4px',
    padding: '2px 6px',
  },
  '.cm-button': {
    backgroundImage: 'none',
    backgroundColor: 'rgb(var(--c-slate-800))',
    color: 'rgb(var(--c-slate-200))',
    border: '1px solid rgb(var(--c-slate-700))',
    borderRadius: '4px',
    padding: '2px 8px',
    cursor: 'pointer',
  },
  '&.cm-focused': {
    outline: 'none',
  },
});

function openReplacePanel(view: EditorView): boolean {
  openSearchPanel(view);
  requestAnimationFrame(() => {
    const input = view.dom.querySelector<HTMLInputElement>('.cm-search input[name="replace"]');
    input?.focus();
    input?.select();
  });
  return true;
}

/** Marks the editor's own sync with the note text (allowed even in a read-only note). */
const externalSync = Annotation.define<boolean>();

/**
 * A read-only note: no typing, and no change from formatting buttons, pastes or inserts
 * either (they dispatch directly); only the sync with the note text gets through.
 */
function readOnlyExtension(on: boolean) {
  if (!on) return [];
  return [
    EditorState.readOnly.of(true),
    EditorState.transactionFilter.of((tr) => (tr.docChanged && !tr.annotation(externalSync) ? [] : tr)),
  ];
}

function runFormat(
  view: EditorView,
  prefix: string,
  suffix = '',
  placeholderText = tr().editorText,
  linePrefix = false
) {
  const { state } = view;
  const sel = state.selection.main;

  if (linePrefix) {
    const startLine = state.doc.lineAt(sel.from);
    const endLine = state.doc.lineAt(sel.to);
    const changes: { from: number; to: number; insert: string }[] = [];
    let allHavePrefix = true;

    for (let ln = startLine.number; ln <= endLine.number; ln++) {
      const lineObj = state.doc.line(ln);
      if (!lineObj.text.startsWith(prefix)) {
        allHavePrefix = false;
        break;
      }
    }

    for (let ln = startLine.number; ln <= endLine.number; ln++) {
      const lineObj = state.doc.line(ln);
      if (allHavePrefix) {
        changes.push({ from: lineObj.from, to: lineObj.from + prefix.length, insert: '' });
      } else {
        changes.push({ from: lineObj.from, to: lineObj.from, insert: prefix });
      }
    }

    view.dispatch({ changes });
    view.focus();
    return;
  }

  const selected = state.sliceDoc(sel.from, sel.to);
  if (selected) {
    // Toggle off if already wrapped with prefix & suffix
    const beforeStart = Math.max(0, sel.from - prefix.length);
    const afterEnd = Math.min(state.doc.length, sel.to + suffix.length);
    const beforeText = state.sliceDoc(beforeStart, sel.from);
    const afterText = state.sliceDoc(sel.to, afterEnd);

    if (
      prefix &&
      beforeText === prefix &&
      afterText === suffix
    ) {
      view.dispatch({
        changes: [
          { from: beforeStart, to: sel.from, insert: '' },
          { from: sel.to, to: afterEnd, insert: '' },
        ],
        selection: { anchor: beforeStart, head: beforeStart + selected.length },
      });
    } else if (
      prefix &&
      selected.startsWith(prefix) &&
      selected.endsWith(suffix) &&
      selected.length >= prefix.length + suffix.length
    ) {
      const inner = selected.slice(prefix.length, selected.length - suffix.length);
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: inner },
        selection: { anchor: sel.from, head: sel.from + inner.length },
      });
    } else {
      const replacement = `${prefix}${selected}${suffix}`;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: replacement },
        selection: {
          anchor: sel.from + prefix.length,
          head: sel.from + prefix.length + selected.length,
        },
      });
    }
  } else {
    const replacement = `${prefix}${placeholderText}${suffix}`;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: replacement },
      selection: {
        anchor: sel.from + prefix.length,
        head: sel.from + prefix.length + placeholderText.length,
      },
    });
  }
  view.focus();
}

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
  (
    {
      value,
      onChange,
      onFocus,
      onCursorChange,
      onScrollFraction,
      onPasteImage,
      wikiLinks = false,
      notePaths = NO_PATHS,
      currentPath = null,
      readOnly = false,
      dropSpot = true,
    },
    ref
  ) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const phrasesCompartmentRef = useRef(new Compartment());
    const placeholderCompartmentRef = useRef(new Compartment());
    const dropSpotCompartmentRef = useRef(new Compartment());
    const wikiCompartmentRef = useRef(new Compartment());
    const readOnlyCompartmentRef = useRef(new Compartment());
    const readOnlyRef = useRef(readOnly);
    const dropSpotOnRef = useRef(dropSpot);
    const dropSpotExt = () => (dropSpotOnRef.current ? dropSpotExtension() : []);
    const wikiSourceRef = useRef({ notePaths, fromPath: currentPath });
    wikiSourceRef.current = { notePaths, fromPath: currentPath };
    const wikiExtension = (on: boolean) => (on ? wikiLinkCompletion(() => wikiSourceRef.current) : []);
    const wikiOnRef = useRef(wikiLinks);
    const lang = useLang();
    const viewRef = useRef<EditorView | null>(null);
    const onChangeRef = useRef(onChange);
    const onFocusRef = useRef(onFocus);
    const onCursorRef = useRef(onCursorChange);
    const onScrollRef = useRef(onScrollFraction);
    const onPasteImageRef = useRef(onPasteImage);
    const syncingScrollRef = useRef(false);
    // Values this editor sent up through onChange that React may still echo back.
    const emittedRef = useRef<string[]>([]);
    const latestValueRef = useRef(value);
    latestValueRef.current = value;

    onChangeRef.current = onChange;
    onFocusRef.current = onFocus;
    onCursorRef.current = onCursorChange;
    onScrollRef.current = onScrollFraction;
    onPasteImageRef.current = onPasteImage;

    useEffect(() => {
      const parent = containerRef.current;
      if (!parent) return;

      const customShortcuts = keymap.of([
        {
          key: 'Mod-b',
          run: (view) => {
            runFormat(view, '**', '**', tr().editorBoldText);
            return true;
          },
        },
        {
          key: 'Mod-i',
          run: (view) => {
            runFormat(view, '*', '*', tr().editorItalicText);
            return true;
          },
        },
        {
          key: 'Mod-k',
          run: (view) => {
            runFormat(view, '[', '](https://)', tr().editorLinkText);
            return true;
          },
        },
        {
          key: 'Mod-`',
          run: (view) => {
            runFormat(view, '`', '`', 'code');
            return true;
          },
        },
        {
          key: 'Mod-Shift-x',
          run: (view) => {
            runFormat(view, '~~', '~~', tr().editorStrikeText);
            return true;
          },
        },
        {
          key: 'Mod-h',
          preventDefault: true,
          run: (view) => openReplacePanel(view),
        },
        {
          key: 'Mod-Shift-h',
          run: (view) => {
            runFormat(view, '==', '==', tr().editorHighlightText);
            return true;
          },
        },
      ]);

      const domEvents = EditorView.domEventHandlers({
        focus: () => {
          onFocusRef.current?.();
          return false;
        },
        compositionend: () => {
          // Apply an external change that arrived while Korean IME was composing.
          setTimeout(() => syncExternalValueRef.current(), 0);
          return false;
        },
        paste: (event) => {
          const items = event.clipboardData?.items;
          if (!items || !onPasteImageRef.current || readOnlyRef.current) return false;
          for (const item of Array.from(items)) {
            if (item.type.startsWith('image/')) {
              const file = item.getAsFile();
              if (file) {
                event.preventDefault();
                void onPasteImageRef.current(file);
                return true;
              }
            }
          }
          return false;
        },
        drop: (event) => {
          const files = event.dataTransfer?.files;
          if (!files || files.length === 0 || !onPasteImageRef.current || readOnlyRef.current) return false;
          const img = Array.from(files).find((f) => f.type.startsWith('image/'));
          if (img) {
            event.preventDefault();
            void onPasteImageRef.current(img);
            return true;
          }
          return false;
        },
      });

      const updateListener = EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const doc = update.state.doc.toString();
          const queue = emittedRef.current;
          queue.push(doc);
          if (queue.length > 20) queue.shift();
          onChangeRef.current(doc);
        }
        if (update.selectionSet || update.docChanged) {
          const sel = update.state.selection.main;
          const lineObj = update.state.doc.lineAt(sel.head);
          onCursorRef.current?.({
            line: lineObj.number,
            col: sel.head - lineObj.from + 1,
            selectedChars: Math.abs(sel.to - sel.from),
          });
        }
      });

      const state = EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          history(),
          foldGutter(),
          bracketMatching(),
          closeBrackets(),
          search(),
          highlightSelectionMatches(),
          EditorView.lineWrapping,
          markdown({ base: markdownLanguage }),
          syntaxHighlighting(markdownHighlightStyle),
          phrasesCompartmentRef.current.of(searchPhrases(getLang())),
          editorTheme,
          placeholderCompartmentRef.current.of(cmPlaceholder(tr().editorPlaceholder)),
          dropSpotCompartmentRef.current.of(dropSpotExt()),
          wikiCompartmentRef.current.of(wikiExtension(wikiOnRef.current)),
          readOnlyCompartmentRef.current.of(readOnlyExtension(readOnlyRef.current)),
          customShortcuts,
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...foldKeymap,
            indentWithTab,
          ]),
          domEvents,
          updateListener,
        ],
      });

      const view = new EditorView({ state, parent });
      viewRef.current = view;

      const scroller = view.scrollDOM;
      const handleScroll = () => {
        if (syncingScrollRef.current) return;
        const maxScroll = scroller.scrollHeight - scroller.clientHeight;
        if (maxScroll <= 0) return;
        onScrollRef.current?.(scroller.scrollTop / maxScroll);
      };
      scroller.addEventListener('scroll', handleScroll, { passive: true });

      return () => {
        scroller.removeEventListener('scroll', handleScroll);
        view.destroy();
        viewRef.current = null;
      };
    }, []);

    // Sync external value changes (AI append, checkbox toggle, reload...).
    // - echoes of what we just typed are ignored (no reverting fast keystrokes)
    // - nothing is replaced while the IME is composing (Korean input)
    // - only the changed range is replaced, so cursor and undo history survive
    const syncExternalValue = () => {
      const view = viewRef.current;
      if (!view) return;
      const target = latestValueRef.current;
      const currentDoc = view.state.doc.toString();
      if (currentDoc === target) {
        emittedRef.current = [];
        return;
      }
      if (emittedRef.current.includes(target)) return;
      if (view.composing) return; // retried on compositionend
      emittedRef.current = [];
      view.dispatch({ changes: minimalChange(currentDoc, target), annotations: externalSync.of(true) });
    };
    const syncExternalValueRef = useRef(syncExternalValue);
    syncExternalValueRef.current = syncExternalValue;

    // Switch the search-panel wording and the empty-note hint when the language changes.
    useEffect(() => {
      viewRef.current?.dispatch({
        effects: [
          phrasesCompartmentRef.current.reconfigure(searchPhrases(lang)),
          placeholderCompartmentRef.current.reconfigure(cmPlaceholder(tr().editorPlaceholder)),
          dropSpotCompartmentRef.current.reconfigure(dropSpotExt()),
        ],
      });
    }, [lang]);

    // Only the switch reconfigures; the note list is read through wikiSourceRef.
    useEffect(() => {
      if (wikiOnRef.current === wikiLinks) return;
      wikiOnRef.current = wikiLinks;
      viewRef.current?.dispatch({ effects: wikiCompartmentRef.current.reconfigure(wikiExtension(wikiLinks)) });
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [wikiLinks]);

    useEffect(() => {
      if (readOnlyRef.current === readOnly) return;
      readOnlyRef.current = readOnly;
      viewRef.current?.dispatch({ effects: readOnlyCompartmentRef.current.reconfigure(readOnlyExtension(readOnly)) });
    }, [readOnly]);

    useEffect(() => {
      syncExternalValue();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [value]);

    useImperativeHandle(
      ref,
      () => ({
        applyFormat: (prefix, suffix = '', placeholderText = tr().editorText, linePrefix = false) => {
          const view = viewRef.current;
          if (!view) return;
          runFormat(view, prefix, suffix, placeholderText, linePrefix);
        },
        insertText: (text, selectOffset, selectLength) => {
          const view = viewRef.current;
          if (!view) return;
          const sel = view.state.selection.main;
          const anchor =
            selectOffset !== undefined ? sel.from + selectOffset : sel.from + text.length;
          const head =
            selectOffset !== undefined && selectLength !== undefined
              ? anchor + selectLength
              : anchor;
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert: text },
            selection: { anchor, head },
          });
          view.focus();
        },
        scrollToLine: (lineNumber) => {
          const view = viewRef.current;
          if (!view) return;
          const clamped = Math.max(1, Math.min(lineNumber, view.state.doc.lines));
          const lineObj = view.state.doc.line(clamped);
          view.dispatch({
            selection: { anchor: lineObj.from },
            effects: EditorView.scrollIntoView(lineObj.from, { y: 'start' }),
          });
        },
        getSelectedText: () => {
          const view = viewRef.current;
          if (!view) return '';
          const sel = view.state.selection.main;
          return view.state.sliceDoc(sel.from, sel.to).trim();
        },
        getSelectionRange: () => {
          const view = viewRef.current;
          if (!view) return null;
          const sel = view.state.selection.main;
          const raw = view.state.sliceDoc(sel.from, sel.to);
          const text = raw.trim();
          if (!text) return null;
          const lead = raw.length - raw.trimStart().length;
          const from = sel.from + lead;
          return { from, to: from + text.length, text };
        },
        placeDropSpot: () => {
          const view = viewRef.current;
          if (!view) return;
          const changes = placeDropSpotChanges(view.state.doc.toString(), view.state.selection.main.head);
          // The marker sits inside one of the inserts; map its start into the new document.
          const set = view.state.changes(changes);
          const ins = changes.find((c) => c.insert.includes(DROP_SPOT_MARK));
          const at = ins ? set.mapPos(ins.from, -1) + ins.insert.indexOf(DROP_SPOT_MARK) : null;
          view.dispatch({
            changes: set,
            userEvent: 'input',
            effects: at === null ? undefined : EditorView.scrollIntoView(at, { y: 'nearest', yMargin: 40 }),
          });
          view.focus();
        },
        openSearch: () => {
          const view = viewRef.current;
          if (!view) return;
          openSearchPanel(view);
        },
        openReplace: () => {
          const view = viewRef.current;
          if (!view) return;
          openReplacePanel(view);
        },
        setSearchTerm: (term: string) => {
          const view = viewRef.current;
          if (!view) return;
          view.dispatch({
            effects: setSearchQuery.of(new SearchQuery({ search: term, caseSensitive: false })),
          });
        },
        findNextMatch: () => {
          const view = viewRef.current;
          if (!view) return;
          findNext(view);
        },
        findPrevMatch: () => {
          const view = viewRef.current;
          if (!view) return;
          findPrevious(view);
        },
        setScrollFraction: (fraction) => {
          const view = viewRef.current;
          if (!view) return;
          const scroller = view.scrollDOM;
          const maxScroll = scroller.scrollHeight - scroller.clientHeight;
          if (maxScroll <= 0) return;
          syncingScrollRef.current = true;
          scroller.scrollTop = fraction * maxScroll;
          requestAnimationFrame(() => {
            syncingScrollRef.current = false;
          });
        },
        focus: () => {
          viewRef.current?.focus();
        },
        getEditState: () => {
          const view = viewRef.current;
          if (!view) return null;
          const sel = view.state.selection.main;
          return { text: view.state.doc.toString(), sel: { from: sel.from, to: sel.to } };
        },
        applyEdit: (text, sel) => {
          const view = viewRef.current;
          if (!view || readOnlyRef.current) return;
          const current = view.state.doc.toString();
          const max = text.length;
          const clamp = (n: number) => Math.max(0, Math.min(max, n));
          view.dispatch({
            changes: current === text ? undefined : minimalChange(current, text),
            selection: { anchor: clamp(sel.from), head: clamp(sel.to) },
            userEvent: 'input',
            scrollIntoView: true,
          });
          view.focus();
        },
        undo: () => {
          const view = viewRef.current;
          if (view && !readOnlyRef.current) cmUndo(view);
        },
        redo: () => {
          const view = viewRef.current;
          if (view && !readOnlyRef.current) cmRedo(view);
        },
      }),
      []
    );

    return <div ref={containerRef} className="h-full w-full overflow-hidden" />;
  }
);
