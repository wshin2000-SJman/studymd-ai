import React, { useEffect, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { useT } from '../i18n/useT';
import { backlinkNoteCount, type Backlink } from '../utils/wikiLink';

interface BacklinksPopoverProps {
  backlinks: Backlink[];
  /** The server stopped early (too many notes); the list may be short. */
  truncated: boolean;
  onOpen: (link: Backlink) => void;
  /** Called when the popover opens, to fetch fresh links. */
  onOpenPopover: () => void;
}

/** Top-bar button "🔗 N" with the notes that link to the open note. */
export const BacklinksPopover: React.FC<BacklinksPopoverProps> = ({ backlinks, truncated, onOpen, onOpenPopover }) => {
  const tr = useT();
  const [open, setOpen] = useState(false);
  // The list has a row per line; the number counts notes.
  const noteCount = backlinkNoteCount(backlinks);
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        onClick={() => {
          if (!open) onOpenPopover();
          setOpen(!open);
        }}
        title={tr.backlinksButtonTitle(noteCount)}
        aria-expanded={open}
        className="flex items-center gap-1 rounded-md border border-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300 hover:border-slate-600 hover:text-slate-100"
      >
        <Link2 className="h-3.5 w-3.5" />
        {noteCount}
      </button>
      {open && (
        <div className="absolute left-0 top-full z-30 mt-1 max-h-80 w-80 max-w-[80vw] overflow-y-auto rounded-lg border border-slate-700 bg-slate-900 p-1 text-xs shadow-xl">
          {backlinks.length === 0 ? (
            <div className="px-2 py-2 text-slate-400">{tr.backlinksEmpty}</div>
          ) : (
            backlinks.map((b) => (
              <button
                key={`${b.path}:${b.line}`}
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpen(b);
                }}
                className="block w-full rounded-md px-2 py-1.5 text-left hover:bg-slate-800"
              >
                <span className="block truncate font-medium text-slate-200">
                  {b.path.replace(/\.md$/i, '')}
                  <span className="ml-1 font-normal text-slate-500">:{b.line}</span>
                </span>
                <span className="block truncate text-[11px] text-slate-400">{b.snippet}</span>
              </button>
            ))
          )}
          {truncated && <div className="px-2 py-1.5 text-[10px] text-amber-400">{tr.backlinksTruncated}</div>}
        </div>
      )}
    </div>
  );
};
