import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  ListTree,
  FilePlus,
  FolderPlus,
  Folder,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  Trash2,
  Pencil,
  Search,
  RefreshCw,
  Globe,
} from 'lucide-react';
import { searchNotes } from '../api/client';
import { htmlRenameTarget } from '../utils/htmlView';
import type { NoteSummary, SearchMatch, TocItem } from '../types';
import { t } from '../i18n/index.ts';
import { useT } from '../i18n/useT.ts';

interface SidebarProps {
  notes: NoteSummary[];
  folders: string[];
  activeNotePath: string | null;
  toc: TocItem[];
  notesDir: string;
  /** The server listed only part of the notes (too many files). */
  notesTruncated?: boolean;
  onSelectNote: (path: string) => void;
  onCreateNote: (name: string) => Promise<void>;
  onRenameNote: (oldPath: string, newName: string) => Promise<void>;
  onDeleteNote: (path: string) => Promise<void>;
  onCreateFolder: (path: string) => Promise<void>;
  onDeleteFolder: (path: string, hasChildren: boolean) => Promise<void>;
  onMoveNote: (notePath: string, targetFolder: string) => Promise<void>;
  onRefreshNotes: () => void;
  onJumpToHeading: (item: TocItem) => void;
  onJumpToSearchMatch: (match: SearchMatch) => void;
  /** Opens the Trash view. */
  onOpenTrash?: () => void;
}

interface TreeNode {
  name: string;
  path: string;
  folders: TreeNode[];
  notes: NoteSummary[];
}

function buildTree(folders: string[], notes: NoteSummary[]): TreeNode {
  const root: TreeNode = { name: '', path: '', folders: [], notes: [] };
  const folderMap = new Map<string, TreeNode>([['', root]]);

  const ensureFolder = (folderPath: string): TreeNode => {
    if (folderMap.has(folderPath)) return folderMap.get(folderPath)!;
    const parts = folderPath.split('/').filter(Boolean);
    let currentPath = '';
    let parent = root;
    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      let node = folderMap.get(currentPath);
      if (!node) {
        node = { name: part, path: currentPath, folders: [], notes: [] };
        folderMap.set(currentPath, node);
        parent.folders.push(node);
      }
      parent = node;
    }
    return parent;
  };

  for (const f of folders) {
    ensureFolder(f);
  }

  for (const note of notes) {
    const lastSlash = note.path.lastIndexOf('/');
    const parentPath = lastSlash === -1 ? '' : note.path.slice(0, lastSlash);
    const parent = ensureFolder(parentPath);
    parent.notes.push(note);
  }

  const sortTree = (node: TreeNode) => {
    node.folders.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    node.notes.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    node.folders.forEach(sortTree);
  };
  sortTree(root);

  return root;
}

interface NoteRowActions {
  select: (path: string) => void;
  startRename: (note: NoteSummary) => void;
  changeRename: (value: string) => void;
  submitRename: (note: NoteSummary) => void;
  cancelRename: () => void;
  remove: (note: NoteSummary) => void;
  dragStart: (path: string) => void;
  dragEnd: () => void;
}

interface NoteRowProps {
  note: NoteSummary;
  depth: number;
  showFolderHint: boolean;
  isActive: boolean;
  isRenaming: boolean;
  isDragging: boolean;
  renameValue: string;
  actions: NoteRowActions;
}

const NoteRow: React.FC<NoteRowProps> = React.memo(({
  note,
  depth,
  showFolderHint,
  isActive,
  isRenaming,
  isDragging,
  renameValue,
  actions,
}) => {
  const tr = useT();
  const folderLabel = note.path.includes('/')
    ? note.path.slice(0, note.path.lastIndexOf('/'))
    : '';

  return (
    <div
      draggable={!isRenaming}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', note.path);
        e.dataTransfer.effectAllowed = 'move';
        actions.dragStart(note.path);
      }}
      onDragEnd={actions.dragEnd}
      onClick={() => {
        if (!isRenaming) actions.select(note.path);
      }}
      style={{ paddingLeft: `${depth * 14 + 10}px` }}
      className={`group flex cursor-pointer items-center justify-between rounded-md py-1.5 pr-2 text-xs transition ${
        isActive
          ? 'bg-indigo-600/20 text-indigo-200 ring-1 ring-indigo-500/40'
          : 'text-slate-300 hover:bg-slate-800/70'
      } ${isDragging ? 'opacity-50' : ''}`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {note.kind === 'html' ? (
          <Globe className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        ) : (
          <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
        {isRenaming ? (
          <input
            type="text"
            autoFocus
            value={renameValue}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => actions.changeRename(e.target.value)}
            onBlur={() => actions.submitRename(note)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                actions.submitRename(note);
              } else if (e.key === 'Escape') {
                actions.cancelRename();
              }
            }}
            className="w-full rounded-sm border border-indigo-500 bg-slate-950 px-1.5 py-0.5 text-xs text-slate-100 focus:outline-hidden"
          />
        ) : (
          <div className="min-w-0">
            <div className="truncate font-medium">{note.name}</div>
            {showFolderHint && folderLabel && (
              <div className="truncate text-[10px] text-slate-500">{folderLabel}</div>
            )}
          </div>
        )}
      </div>
      {!isRenaming && (
        <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              actions.startRename(note);
            }}
            title={tr.rename}
            className="rounded-sm p-1 text-slate-500 hover:bg-slate-800 hover:text-indigo-300"
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              actions.remove(note);
            }}
            title={tr.delete}
            className="rounded-sm p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
});
NoteRow.displayName = 'NoteRow';

export const Sidebar: React.FC<SidebarProps> = React.memo(({
  notes,
  folders,
  activeNotePath,
  toc,
  notesDir,
  notesTruncated = false,
  onSelectNote,
  onCreateNote,
  onRenameNote,
  onDeleteNote,
  onCreateFolder,
  onDeleteFolder,
  onMoveNote,
  onRefreshNotes,
  onJumpToHeading,
  onJumpToSearchMatch,
  onOpenTrash,
}) => {
  const tr = useT();
  const [tab, setTab] = useState<'files' | 'toc'>('files');
  const [search, setSearch] = useState('');
  const [searchMode, setSearchMode] = useState<'name' | 'content'>('name');
  const [contentMatches, setContentMatches] = useState<SearchMatch[]>([]);
  const [isSearchingContent, setIsSearchingContent] = useState(false);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [creatingMode, setCreatingMode] = useState<'none' | 'note' | 'folder'>('none');
  const [targetFolderForNew, setTargetFolderForNew] = useState<string>('');
  const [newItemName, setNewItemName] = useState('');
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [draggingNotePath, setDraggingNotePath] = useState<string | null>(null);
  const [dragOverFolder, setDragOverFolder] = useState<string | null>(null);

  useEffect(() => {
    if (searchMode !== 'content') {
      setContentMatches([]);
      return;
    }
    const q = search.trim();
    if (!q) {
      setContentMatches([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setIsSearchingContent(true);
      try {
        // html pages too (line 0); the desktop server never sends pdf, but keep it out anyway.
        const res = await searchNotes(q, { kinds: 'all' });
        if (!cancelled) setContentMatches(res.filter((m) => m.kind !== 'pdf'));
      } catch {
        if (!cancelled) setContentMatches([]);
      } finally {
        if (!cancelled) setIsSearchingContent(false);
      }
    }, 260);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search, searchMode]);

  const filteredNotes = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter(
      (n) =>
        n.name.toLowerCase().includes(q) || n.path.toLowerCase().includes(q)
    );
  }, [notes, search]);

  const tree = useMemo(() => buildTree(folders, notes), [folders, notes]);

  const toggleFolder = (folderPath: string) => {
    setExpandedFolders((prev) => ({
      ...prev,
      [folderPath]: !(prev[folderPath] ?? true),
    }));
  };

  const openCreateNote = (folderPath = '') => {
    setCreatingMode('note');
    setTargetFolderForNew(folderPath);
    setNewItemName('');
    if (folderPath) {
      setExpandedFolders((prev) => ({ ...prev, [folderPath]: true }));
    }
  };

  const openCreateFolder = (parentFolder = '') => {
    setCreatingMode('folder');
    setTargetFolderForNew(parentFolder);
    setNewItemName('');
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newItemName.trim();
    if (!trimmed) return;
    const fullPath = targetFolderForNew ? `${targetFolderForNew}/${trimmed}` : trimmed;
    if (creatingMode === 'note') {
      await onCreateNote(fullPath);
    } else if (creatingMode === 'folder') {
      await onCreateFolder(fullPath);
      setExpandedFolders((prev) => ({ ...prev, [fullPath]: true }));
    }
    setNewItemName('');
    setCreatingMode('none');
    setTargetFolderForNew('');
    setTab('files');
  };

  const handleDropOnFolder = async (e: React.DragEvent, targetFolder: string) => {
    e.preventDefault();
    e.stopPropagation();
    const notePath = e.dataTransfer.getData('text/plain') || draggingNotePath;
    setDragOverFolder(null);
    setDraggingNotePath(null);
    if (!notePath) return;

    const currentParent = notePath.includes('/')
      ? notePath.slice(0, notePath.lastIndexOf('/'))
      : '';
    if (currentParent === targetFolder) return;

    await onMoveNote(notePath, targetFolder);
    if (targetFolder) {
      setExpandedFolders((prev) => ({ ...prev, [targetFolder]: true }));
    }
  };

  const handleRenameSubmit = async (note: NoteSummary) => {
    const trimmed = renameValue.trim();
    setRenamingPath(null);
    if (!trimmed || trimmed === note.name) return;
    const parent = note.path.includes('/')
      ? note.path.slice(0, note.path.lastIndexOf('/'))
      : '';
    const newName = parent ? `${parent}/${trimmed}` : trimmed;
    // The list shows html names without the extension; the server renames html only to html.
    const newFullName = note.kind === 'html' ? htmlRenameTarget(newName, note.path) : newName;
    await onRenameNote(note.path, newFullName);
  };

  // Row callbacks never change (they read the latest values through this ref),
  // so typing in a note doesn't redraw every row of a long note list.
  const latestRef = useRef({ onSelectNote, onDeleteNote, handleRenameSubmit });
  latestRef.current = { onSelectNote, onDeleteNote, handleRenameSubmit };
  const rowActions = useMemo<NoteRowActions>(
    () => ({
      select: (path) => latestRef.current.onSelectNote(path),
      startRename: (note) => {
        setRenamingPath(note.path);
        setRenameValue(note.name);
      },
      changeRename: setRenameValue,
      submitRename: (note) => void latestRef.current.handleRenameSubmit(note),
      cancelRename: () => setRenamingPath(null),
      remove: (note) => {
        if (window.confirm(t().sidebarConfirmDeleteNote(note.name))) {
          latestRef.current.onDeleteNote(note.path);
        }
      },
      dragStart: (path) => setDraggingNotePath(path),
      dragEnd: () => {
        setDraggingNotePath(null);
        setDragOverFolder(null);
      },
    }),
    []
  );

  const renderNoteItem = (note: NoteSummary, depth: number, showFolderHint = false) => {
    const isRenaming = renamingPath === note.path;
    return (
      <NoteRow
        key={note.path}
        note={note}
        depth={depth}
        showFolderHint={showFolderHint}
        isActive={note.path === activeNotePath}
        isRenaming={isRenaming}
        isDragging={draggingNotePath === note.path}
        renameValue={isRenaming ? renameValue : ''}
        actions={rowActions}
      />
    );
  };

  const renderFolderNode = (node: TreeNode, depth: number) => {
    const isExpanded = expandedFolders[node.path] ?? true;
    const isDragTarget = dragOverFolder === node.path;
    const hasChildren = node.folders.length > 0 || node.notes.length > 0;

    return (
      <div key={node.path}>
        <div
          onClick={() => toggleFolder(node.path)}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (dragOverFolder !== node.path) setDragOverFolder(node.path);
          }}
          onDragLeave={() => {
            if (dragOverFolder === node.path) setDragOverFolder(null);
          }}
          onDrop={(e) => handleDropOnFolder(e, node.path)}
          style={{ paddingLeft: `${depth * 14 + 6}px` }}
          className={`group flex cursor-pointer items-center justify-between rounded-md py-1.5 pr-1.5 text-xs transition ${
            isDragTarget
              ? 'bg-indigo-600/30 text-indigo-200 ring-1 ring-indigo-500'
              : 'text-slate-300 hover:bg-slate-800/70'
          }`}
        >
          <div className="flex min-w-0 items-center gap-1">
            {isExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            )}
            {isExpanded ? (
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
            ) : (
              <Folder className="h-3.5 w-3.5 shrink-0 text-indigo-400/80" />
            )}
            <span className="truncate font-medium">{node.name}</span>
          </div>

          <div className="hidden items-center gap-0.5 group-hover:flex">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openCreateNote(node.path);
              }}
              title={tr.sidebarNewNoteInFolder(node.name)}
              className="rounded-sm p-1 text-slate-400 hover:bg-indigo-600/30 hover:text-indigo-200"
            >
              <FilePlus className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDeleteFolder(node.path, hasChildren);
              }}
              title={tr.sidebarDeleteFolder}
              className="rounded-sm p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        </div>

        {isExpanded && (
          <div className="space-y-0.5">
            {node.folders.map((child) => renderFolderNode(child, depth + 1))}
            {node.notes.map((n) => renderNoteItem(n, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="flex h-full w-full flex-col border-r border-slate-800 bg-slate-900/70">
      {/* Tab switcher */}
      <div className="flex items-center border-b border-slate-800 p-2 gap-1">
        <button
          type="button"
          onClick={() => setTab('files')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition ${
            tab === 'files'
              ? 'bg-indigo-600 text-white shadow-xs'
              : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
          }`}
        >
          <FileText className="h-3.5 w-3.5" />
          {tr.sidebarTabNotes(notes.length)}
        </button>
        <button
          type="button"
          onClick={() => setTab('toc')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition ${
            tab === 'toc'
              ? 'bg-indigo-600 text-white shadow-xs'
              : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
          }`}
        >
          <ListTree className="h-3.5 w-3.5" />
          {tr.sidebarTabToc(toc.length)}
        </button>
      </div>

      {tab === 'toc' ? (
        <div className="flex-1 overflow-y-auto p-3">
          {toc.length === 0 ? (
            <div className="mt-8 text-center text-xs text-slate-500 leading-relaxed">
              {tr.sidebarTocHintPre}<code className="rounded-sm bg-slate-800 px-1 py-0.5 text-slate-300">{tr.sidebarTocHeading}</code>{tr.sidebarTocHintPost}
              <br />
              {tr.sidebarTocHint2}
            </div>
          ) : (
            <nav className="space-y-0.5">
              {toc.map((item) => (
                <button
                  key={`${item.id}-${item.line}`}
                  type="button"
                  onClick={() => onJumpToHeading(item)}
                  style={{ paddingLeft: `${(item.level - 1) * 12 + 8}px` }}
                  className="group flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs text-slate-300 transition hover:bg-slate-800/80 hover:text-indigo-300"
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-600 group-hover:bg-indigo-400" />
                  <span className="truncate">{item.text}</span>
                </button>
              ))}
            </nav>
          )}
        </div>
      ) : (
        <div className="flex flex-1 flex-col overflow-hidden">
          <div className="space-y-2 border-b border-slate-800 p-2.5">
            <div className="flex items-center gap-1">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={searchMode === 'name' ? tr.sidebarSearchNamePh : tr.sidebarSearchContentPh}
                  className="w-full rounded-md border border-slate-700/80 bg-slate-950/70 py-1.5 pl-8 pr-2 text-xs text-slate-200 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-hidden"
                />
              </div>
              <button
                type="button"
                onClick={() =>
                  setSearchMode((m) => (m === 'name' ? 'content' : 'name'))
                }
                title={searchMode === 'name' ? tr.sidebarSwitchToContent : tr.sidebarSwitchToName}
                className={`rounded-md border px-1.5 py-1 text-[10px] font-medium transition ${
                  searchMode === 'content'
                    ? 'border-indigo-500 bg-indigo-600/20 text-indigo-300'
                    : 'border-slate-700 text-slate-400 hover:bg-slate-800'
                }`}
              >
                {searchMode === 'content' ? tr.sidebarModeContent : tr.sidebarModeName}
              </button>
              <button
                type="button"
                onClick={() =>
                  creatingMode === 'note' && !targetFolderForNew
                    ? setCreatingMode('none')
                    : openCreateNote('')
                }
                title={tr.sidebarNewNote}
                className="rounded-md bg-indigo-600 p-1.5 text-white hover:bg-indigo-500"
              >
                <FilePlus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  creatingMode === 'folder'
                    ? setCreatingMode('none')
                    : openCreateFolder('')
                }
                title={tr.sidebarNewFolder}
                className="rounded-md border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800 hover:text-indigo-300"
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={onRefreshNotes}
                title={tr.sidebarRefresh}
                className="rounded-md border border-slate-700 p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
              {onOpenTrash && (
                <button
                  type="button"
                  data-testid="open-trash"
                  onClick={onOpenTrash}
                  title={tr.trashButtonTitle}
                  aria-label={tr.trashTitle}
                  className="rounded-md border border-slate-700 p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {creatingMode !== 'none' && (
              <form onSubmit={handleCreateSubmit} className="space-y-1">
                {targetFolderForNew && (
                  <div className="truncate text-[10px] text-indigo-300">
                    {tr.sidebarLocation(targetFolderForNew)}
                  </div>
                )}
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    autoFocus
                    value={newItemName}
                    onChange={(e) => setNewItemName(e.target.value)}
                    placeholder={
                      creatingMode === 'folder'
                        ? tr.sidebarNewFolderPh
                        : tr.sidebarNewNotePh
                    }
                    className="flex-1 rounded-md border border-indigo-500/60 bg-slate-950 px-2 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-hidden"
                  />
                  <button
                    type="submit"
                    className="rounded-md bg-indigo-600 px-2 py-1 text-xs font-medium text-white hover:bg-indigo-500"
                  >
                    {tr.sidebarCreate}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Root drop zone while dragging */}
          {draggingNotePath && draggingNotePath.includes('/') && (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                setDragOverFolder('');
              }}
              onDragLeave={() => {
                if (dragOverFolder === '') setDragOverFolder(null);
              }}
              onDrop={(e) => handleDropOnFolder(e, '')}
              className={`mx-2 mt-2 rounded-md border border-dashed px-2.5 py-1.5 text-center text-[11px] transition ${
                dragOverFolder === ''
                  ? 'border-indigo-400 bg-indigo-600/20 text-indigo-200'
                  : 'border-slate-700 text-slate-400'
              }`}
            >
              {tr.sidebarDropToRoot}
            </div>
          )}

          <div
            className="flex-1 overflow-y-auto p-2 space-y-0.5"
            onDragOver={(e) => {
              if (draggingNotePath) e.preventDefault();
            }}
            onDrop={(e) => {
              if (e.target === e.currentTarget) {
                handleDropOnFolder(e, '');
              }
            }}
          >
            {search.trim() ? (
              searchMode === 'content' ? (
                isSearchingContent ? (
                  <div className="mt-6 text-center text-xs text-slate-500">
                    {tr.sidebarSearchingContent}
                  </div>
                ) : contentMatches.length === 0 ? (
                  <div className="mt-6 text-center text-xs text-slate-500">
                    {tr.sidebarNoContentMatch}
                  </div>
                ) : (
                  <div className="space-y-1">
                    {contentMatches.map((m, idx) => (
                      <button
                        key={`${m.path}:${m.line}:${idx}`}
                        type="button"
                        onClick={() => onJumpToSearchMatch(m)}
                        className="w-full rounded-md border border-slate-800/80 bg-slate-950/60 px-2.5 py-2 text-left transition hover:border-indigo-500/50 hover:bg-slate-800/70"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-indigo-300">
                          <span className="truncate">{m.name}</span>
                          {m.line > 0 ? (
                            <span className="shrink-0 font-mono text-[10px] text-slate-500">
                              Ln {m.line}
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">
                          {m.snippet}
                        </div>
                      </button>
                    ))}
                  </div>
                )
              ) : filteredNotes.length === 0 ? (
                <div className="mt-6 text-center text-xs text-slate-500">
                  {tr.sidebarNoResults}
                </div>
              ) : (
                filteredNotes.map((note) => renderNoteItem(note, 0, true))
              )
            ) : tree.folders.length === 0 && tree.notes.length === 0 ? (
              <div className="mt-6 text-center text-xs text-slate-500">
                {tr.sidebarNoNotes}
              </div>
            ) : (
              <>
                {tree.folders.map((folderNode) => renderFolderNode(folderNode, 0))}
                {tree.notes.map((note) => renderNoteItem(note, 0))}
              </>
            )}
          </div>
        </div>
      )}

      {/* Footer showing local folder */}
      <div className="border-t border-slate-800 px-3 py-2 text-[11px] text-slate-500">
        {notesTruncated && (
          <div className="mb-1.5 rounded-sm border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-amber-300">
            {tr.sidebarTooMany}
          </div>
        )}
        <div className="flex items-center gap-1.5 truncate" title={notesDir}>
          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-500" />
          <span className="truncate">{notesDir || tr.sidebarLocalFolder}</span>
        </div>
      </div>
    </aside>
  );
});
