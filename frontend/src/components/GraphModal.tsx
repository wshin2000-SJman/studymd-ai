import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Network, X } from 'lucide-react';
import { useT } from '../i18n/useT';
import { buildLinkGraph, graphKey, limitGraph } from '../utils/wikiLink';
import { createLayout, type LayoutRun } from '../utils/forceLayout';
import type { NoteLinks } from '../types';

/** Most nodes drawn; above this, the most linked notes are kept (see limitGraph). */
const MAX_NODES = 2000;
/** Folder colours: mid-tone hues readable on the light and the dark themes. */
const FOLDER_COLORS = ['#5b8def', '#e0864a', '#4fae7b', '#c8619b', '#9a7be0', '#c9a43a', '#47a9b8', '#d1615d'];
const NODE_R = 4;

interface GraphModalProps {
  links: NoteLinks[];
  notePaths: readonly string[];
  currentPath: string | null;
  onOpenNote: (path: string) => void;
  onClose: () => void;
}

const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/i, '');
const topFolder = (p: string) => (p.includes('/') ? p.slice(0, p.indexOf('/')) : '');

function accentColor(): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--c-accent-400').trim();
  return v ? `rgb(${v})` : '#818cf8';
}

function textColor(): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--c-slate-300').trim();
  return v ? `rgb(${v})` : '#cbd5e1';
}

/** Map of every note and its [[links]], on a 2D canvas: wheel zooms, drag pans, click opens. */
const GraphModal: React.FC<GraphModalProps> = ({ links, notePaths, currentPath, onOpenNote, onClose }) => {
  const tr = useT();
  const built = useMemo(() => limitGraph(buildLinkGraph(links, notePaths), MAX_NODES), [links, notePaths]);
  // A refetch (opening the graph asks for fresh links) with nothing new keeps the same graph object,
  // so the layout is not run again and the user's zoom stays.
  const key = graphKey(built);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const graph = useMemo(() => built, [key]);
  const [layout, setLayout] = useState<LayoutRun | null>(null);
  const [query, setQuery] = useState('');
  const [hover, setHover] = useState<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const view = useRef({ scale: 1, tx: 0, ty: 0 });
  /** The user zoomed or moved: stop fitting the view to the growing layout. */
  const userMoved = useRef(false);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const [, redraw] = useState(0);

  // Lay out in slices of about 12 ms per frame, so a big library never freezes the page;
  // the picture settles while it is drawn.
  useEffect(() => {
    const run = createLayout(graph.nodes.length, graph.edges, { seed: 1 });
    userMoved.current = false;
    setLayout(run);
    let frame = 0;
    const tick = () => {
      const until = performance.now() + 12;
      let finished = run.step(1);
      while (!finished && performance.now() < until) finished = run.step(1);
      redraw((n) => n + 1);
      if (!finished) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [graph]);

  const colorIndex = useMemo(() => {
    const folders = new Map<string, number>();
    return graph.nodes.map((p) => {
      const f = topFolder(p);
      if (!folders.has(f)) folders.set(f, folders.size);
      return folders.get(f)! % FOLDER_COLORS.length;
    });
  }, [graph]);

  const matches = useMemo(() => {
    const q = query.trim().normalize('NFC').toLowerCase();
    if (!q) return null;
    return new Set(graph.nodes.flatMap((p, i) => (nameOf(p).normalize('NFC').toLowerCase().includes(q) ? [i] : [])));
  }, [graph, query]);

  // Fit the whole graph in the canvas while it is laid out, until the user zooms or moves.
  const fit = () => {
    const box = boxRef.current;
    if (!layout || !box || graph.nodes.length === 0 || userMoved.current) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < graph.nodes.length; i++) {
      minX = Math.min(minX, layout.x[i]);
      maxX = Math.max(maxX, layout.x[i]);
      minY = Math.min(minY, layout.y[i]);
      maxY = Math.max(maxY, layout.y[i]);
    }
    const w = box.clientWidth;
    const h = box.clientHeight;
    const scale = Math.min(w / (maxX - minX + 80), h / (maxY - minY + 80), 2);
    view.current = { scale, tx: w / 2 - ((minX + maxX) / 2) * scale, ty: h / 2 - ((minY + maxY) / 2) * scale };
  };

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const box = boxRef.current;
    if (!canvas || !box) return;
    const dpr = window.devicePixelRatio || 1;
    const w = box.clientWidth;
    const h = box.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!layout) return;
    const { scale, tx, ty } = view.current;
    const sx = (i: number) => layout.x[i] * scale + tx;
    const sy = (i: number) => layout.y[i] * scale + ty;
    const dim = (i: number) => matches !== null && !matches.has(i);

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.beginPath();
    for (const [a, b] of graph.edges) {
      if (dim(a) && dim(b)) continue;
      ctx.moveTo(sx(a), sy(a));
      ctx.lineTo(sx(b), sy(b));
    }
    ctx.stroke();

    const accent = accentColor();
    const text = textColor();
    const current = currentPath === null ? -1 : graph.nodes.indexOf(currentPath);
    ctx.font = '11px D2Coding, monospace';
    ctx.textAlign = 'center';
    for (let i = 0; i < graph.nodes.length; i++) {
      ctx.globalAlpha = dim(i) ? 0.15 : 1;
      ctx.fillStyle = i === current ? accent : FOLDER_COLORS[colorIndex[i]];
      ctx.beginPath();
      ctx.arc(sx(i), sy(i), i === current ? NODE_R + 2 : NODE_R, 0, Math.PI * 2);
      ctx.fill();
      const labelled = i === hover || i === current || (matches?.has(i) ?? false) || scale >= 1.2;
      if (labelled && !dim(i)) {
        ctx.fillStyle = text;
        ctx.fillText(nameOf(graph.nodes[i]), sx(i), sy(i) - NODE_R - 4);
      }
    }
    ctx.globalAlpha = 1;
  }, [layout, graph, matches, hover, currentPath, colorIndex]);

  useEffect(() => {
    fit();
    draw();
  });

  useEffect(() => {
    const onResize = () => draw();
    const onKey = (e: KeyboardEvent) => {
      // Not while a Korean syllable is being composed in the search box.
      if (e.key === 'Escape' && !e.isComposing) onClose();
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKey);
    };
  }, [draw, onClose]);

  const nodeAt = (clientX: number, clientY: number): number | null => {
    const canvas = canvasRef.current;
    if (!canvas || !layout) return null;
    const rect = canvas.getBoundingClientRect();
    const { scale, tx, ty } = view.current;
    const px = (clientX - rect.left - tx) / scale;
    const py = (clientY - rect.top - ty) / scale;
    const reach = (NODE_R + 4) / scale;
    let best: number | null = null;
    let bestD = reach * reach;
    for (let i = 0; i < graph.nodes.length; i++) {
      const d = (layout.x[i] - px) ** 2 + (layout.y[i] - py) ** 2;
      if (d <= bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onMouseDown={onClose}>
      {/* aria-modal: the note behind skips its own shortcuts (Ctrl+E/F/H) while this is open. */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={tr.graphTitle}
        className="flex h-[85vh] w-[92vw] max-w-6xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 px-4 py-2 text-xs">
          <Network className="h-4 w-4 text-indigo-400" />
          <span className="font-semibold text-slate-100">{tr.graphTitle}</span>
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr.graphSearchPlaceholder}
            className="ml-2 w-48 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100 focus:border-indigo-500 focus:outline-hidden"
          />
          <span className="text-[10px] text-slate-500">{tr.graphHint}</span>
          {graph.total > graph.nodes.length && (
            <span className="text-[10px] text-amber-400">{tr.graphTooMany(graph.nodes.length, graph.total)}</span>
          )}
          <button
            type="button"
            onClick={onClose}
            className="ml-auto rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            aria-label="close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div ref={boxRef} className="relative min-h-0 flex-1">
          <canvas
            ref={canvasRef}
            className="absolute inset-0 cursor-grab active:cursor-grabbing"
            onWheel={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const mx = e.clientX - rect.left;
              const my = e.clientY - rect.top;
              const v = view.current;
              const next = Math.min(8, Math.max(0.05, v.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
              v.tx = mx - ((mx - v.tx) * next) / v.scale;
              v.ty = my - ((my - v.ty) * next) / v.scale;
              v.scale = next;
              userMoved.current = true;
              draw();
            }}
            onMouseDown={(e) => {
              drag.current = { x: e.clientX, y: e.clientY, moved: false };
            }}
            onMouseMove={(e) => {
              const d = drag.current;
              if (d) {
                const ddx = e.clientX - d.x;
                const ddy = e.clientY - d.y;
                if (Math.abs(ddx) + Math.abs(ddy) > 3) d.moved = userMoved.current = true;
                if (d.moved) {
                  view.current.tx += ddx;
                  view.current.ty += ddy;
                  d.x = e.clientX;
                  d.y = e.clientY;
                  draw();
                }
                return;
              }
              const over = nodeAt(e.clientX, e.clientY);
              if (over !== hover) setHover(over);
            }}
            onMouseUp={(e) => {
              const d = drag.current;
              drag.current = null;
              if (d && d.moved) return;
              const hit = nodeAt(e.clientX, e.clientY);
              if (hit !== null) {
                onOpenNote(graph.nodes[hit]);
                onClose();
              }
            }}
            onMouseLeave={() => {
              drag.current = null;
              setHover(null);
            }}
          />
          {!layout && (
            <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-400">…</div>
          )}
        </div>
      </div>
    </div>
  );
};

export default GraphModal;
