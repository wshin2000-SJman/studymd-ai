import React, { useMemo, useState } from 'react';
import {
  FileText,
  ListTree,
  Plus,
  Trash2,
  Search,
  FolderOpen,
  RefreshCw,
} from 'lucide-react';
import type { NoteSummary, TocItem } from '../types';

interface SidebarProps {
  notes: NoteSummary[];
  activeNotePath: string | null;
  toc: TocItem[];
  notesDir: string;
  onSelectNote: (path: string) => void;
  onCreateNote: (name: string) => Promise<void>;
  onDeleteNote: (path: string) => Promise<void>;
  onRefreshNotes: () => void;
  onJumpToHeading: (item: TocItem) => void;
}

export const Sidebar: React.FC<SidebarProps> = React.memo(({
  notes,
  activeNotePath,
  toc,
  notesDir,
  onSelectNote,
  onCreateNote,
  onDeleteNote,
  onRefreshNotes,
  onJumpToHeading,
}) => {
  const [tab, setTab] = useState<'toc' | 'files'>('toc');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [newNoteName, setNewNoteName] = useState('');

  const filteredNotes = useMemo(
    () =>
      notes.filter((n) =>
        n.name.toLowerCase().includes(search.toLowerCase())
      ),
    [notes, search]
  );

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newNoteName.trim();
    if (!trimmed) return;
    await onCreateNote(trimmed);
    setNewNoteName('');
    setCreating(false);
    setTab('files');
  };

  return (
    <aside className="flex h-full w-full flex-col border-r border-slate-800 bg-slate-900/70">
      {/* Tab switcher */}
      <div className="flex items-center border-b border-slate-800 p-2 gap-1">
        <button
          type="button"
          onClick={() => setTab('toc')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition ${
            tab === 'toc'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
          }`}
        >
          <ListTree className="h-3.5 w-3.5" />
          실시간 목차 ({toc.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('files')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition ${
            tab === 'files'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
          }`}
        >
          <FileText className="h-3.5 w-3.5" />
          노트 ({notes.length})
        </button>
      </div>

      {tab === 'toc' ? (
        <div className="flex-1 overflow-y-auto p-3">
          {toc.length === 0 ? (
            <div className="mt-8 text-center text-xs text-slate-500 leading-relaxed">
              마크다운에 <code className="rounded bg-slate-800 px-1 py-0.5 text-slate-300"># 제목</code>을 작성하면
              <br />
              여기에 실시간 목차가 생성됩니다.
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
            <div className="flex items-center gap-1.5">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="노트 검색..."
                  className="w-full rounded-md border border-slate-700/80 bg-slate-950/70 py-1.5 pl-8 pr-2 text-xs text-slate-200 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() => setCreating((prev) => !prev)}
                title="새 마크다운 노트 만들기"
                className="rounded-md bg-indigo-600 p-1.5 text-white hover:bg-indigo-500"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={onRefreshNotes}
                title="목록 새로고침"
                className="rounded-md border border-slate-700 p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </div>

            {creating && (
              <form onSubmit={handleCreateSubmit} className="flex items-center gap-1">
                <input
                  type="text"
                  autoFocus
                  value={newNoteName}
                  onChange={(e) => setNewNoteName(e.target.value)}
                  placeholder="새 노트 제목 (예: 운영체제_정리)"
                  className="flex-1 rounded-md border border-indigo-500/60 bg-slate-950 px-2 py-1 text-xs text-slate-100 placeholder-slate-500 focus:outline-none"
                />
                <button
                  type="submit"
                  className="rounded-md bg-indigo-600 px-2 py-1 text-xs font-medium text-white hover:bg-indigo-500"
                >
                  생성
                </button>
              </form>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {filteredNotes.length === 0 ? (
              <div className="mt-6 text-center text-xs text-slate-500">
                노트가 없습니다.
              </div>
            ) : (
              filteredNotes.map((note) => {
                const isActive = note.path === activeNotePath;
                return (
                  <div
                    key={note.path}
                    onClick={() => onSelectNote(note.path)}
                    className={`group flex cursor-pointer items-center justify-between rounded-md px-2.5 py-2 text-xs transition ${
                      isActive
                        ? 'bg-indigo-600/20 text-indigo-200 ring-1 ring-indigo-500/40'
                        : 'text-slate-300 hover:bg-slate-800/70'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      <span className="truncate font-medium">{note.name}</span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (window.confirm(`'${note.name}.md' 노트를 삭제할까요?`)) {
                          onDeleteNote(note.path);
                        }
                      }}
                      title="삭제"
                      className="hidden rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300 group-hover:block"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Footer showing local folder */}
      <div className="border-t border-slate-800 px-3 py-2 text-[11px] text-slate-500">
        <div className="flex items-center gap-1.5 truncate" title={notesDir}>
          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-500" />
          <span className="truncate">{notesDir || '로컬 폴더'}</span>
        </div>
      </div>
    </aside>
  );
});

Sidebar.displayName = 'Sidebar';
