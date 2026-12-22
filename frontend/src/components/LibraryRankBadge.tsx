import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Award, BookOpen, Check, FileText, Folder, Bookmark, Sparkles } from 'lucide-react';
import type { LibraryStats } from '../types';
import { useT } from '../i18n/useT.ts';
import { dateLocale } from '../i18n/index.ts';
import type { ko } from '../i18n/ko.ts';

interface LibraryTier {
  level: number;
  minScore: number;
}

const LIBRARY_TIERS: LibraryTier[] = [
  { level: 1, minScore: 0 },
  { level: 2, minScore: 3000 },
  { level: 3, minScore: 10000 },
  { level: 4, minScore: 24000 },
  { level: 5, minScore: 50000 },
  { level: 6, minScore: 100000 },
  { level: 7, minScore: 200000 },
  { level: 8, minScore: 400000 },
  { level: 9, minScore: 760000 },
  { level: 10, minScore: 1300000 },
  { level: 11, minScore: 2000000 },
  { level: 12, minScore: 3000000 },
  { level: 13, minScore: 5000000 },
];

function tierName(tr: typeof ko, level: number): string {
  return tr[`rankTier${level}` as keyof typeof ko] as string;
}

function computeLibraryScore(stats: LibraryStats): number {
  return stats.total_chars + stats.total_notes * 300 + stats.total_footnotes * 150;
}

interface LibraryRankBadgeProps {
  stats: LibraryStats | null;
}

export const LibraryRankBadge: React.FC<LibraryRankBadgeProps> = React.memo(({ stats }) => {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  const progress = useMemo(() => {
    const safeStats: LibraryStats = stats ?? {
      total_notes: 0,
      total_folders: 0,
      total_chars: 0,
      total_chars_no_spaces: 0,
      total_words: 0,
      total_footnotes: 0,
    };
    const score = computeLibraryScore(safeStats);
    let currentTier = LIBRARY_TIERS[0];
    let nextTier: LibraryTier | null = LIBRARY_TIERS[1] ?? null;

    for (let i = 0; i < LIBRARY_TIERS.length; i++) {
      if (score >= LIBRARY_TIERS[i].minScore) {
        currentTier = LIBRARY_TIERS[i];
        nextTier = LIBRARY_TIERS[i + 1] ?? null;
      } else {
        break;
      }
    }

    let percent = 100;
    let remaining = 0;
    if (nextTier) {
      const span = Math.max(1, nextTier.minScore - currentTier.minScore);
      percent = Math.min(100, Math.max(0, ((score - currentTier.minScore) / span) * 100));
      remaining = Math.max(0, nextTier.minScore - score);
    }

    return { safeStats, score, currentTier, nextTier, percent, remaining };
  }, [stats]);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={tr.rankBadgeTitle}
        className="group flex items-center gap-2 rounded-lg border border-slate-700/80 bg-slate-800/70 px-2.5 py-1 text-xs transition hover:border-indigo-500/70 hover:bg-slate-800"
      >
        <Award className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
        <span className="font-mono text-[10px] font-bold text-indigo-300">
          Lv.{progress.currentTier.level}
        </span>
        <span className="max-w-[120px] truncate font-medium text-slate-200">
          {tierName(tr, progress.currentTier.level)}
        </span>
        <span className="hidden h-1.5 w-12 overflow-hidden rounded-full bg-slate-950 sm:inline-block">
          <span
            style={{ width: `${progress.percent}%` }}
            className="block h-full rounded-full bg-indigo-500 transition-all duration-300"
          />
        </span>
      </button>

      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-80 rounded-xl border border-slate-700 bg-slate-900 p-4 shadow-2xl sm:w-96">
          {/* Header */}
          <div className="flex items-start justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-indigo-400">
                <Sparkles className="h-3.5 w-3.5" />
                {tr.rankPanelTitle}
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono text-xs font-bold text-indigo-300">
                  Lv.{progress.currentTier.level}
                </span>
                <span className="text-base font-bold text-slate-100">
                  {tierName(tr, progress.currentTier.level)}
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1 text-right">
              <div className="text-[10px] text-slate-500">{tr.rankKnowledgePoints}</div>
              <div className="font-mono text-xs font-semibold text-indigo-300">
                {progress.score.toLocaleString(dateLocale())} pt
              </div>
            </div>
          </div>

          {/* Progress to next tier */}
          <div className="mt-3">
            <div className="mb-1.5 flex items-center justify-between text-[11px]">
              {progress.nextTier ? (
                <>
                  <span className="text-slate-400">
                    {tr.rankNext}{' '}
                    <strong className="text-slate-200">
                      Lv.{progress.nextTier.level} {tierName(tr, progress.nextTier.level)}
                    </strong>
                  </span>
                  <span className="font-mono text-indigo-300">
                    {progress.percent.toFixed(1)}%
                  </span>
                </>
              ) : (
                <span className="font-semibold text-amber-400">
                  {tr.rankMax}
                </span>
              )}
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-950">
              <div
                style={{ width: `${progress.percent}%` }}
                className="h-full rounded-full bg-indigo-500 transition-all duration-300"
              />
            </div>
            {progress.nextTier && (
              <div className="mt-1 text-right text-[10px] text-slate-500">
                {tr.rankRemaining(progress.remaining)}
              </div>
            )}
          </div>

          {/* Stat grid */}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <div className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-2">
              <FileText className="h-3.5 w-3.5 text-indigo-400" />
              <div>
                <div className="text-[10px] text-slate-500">{tr.rankStatNotes}</div>
                <div className="font-mono text-xs font-semibold text-slate-100">
                  {tr.rankUnitNotes(progress.safeStats.total_notes)}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-2">
              <BookOpen className="h-3.5 w-3.5 text-indigo-400" />
              <div>
                <div className="text-[10px] text-slate-500">{tr.rankStatChars}</div>
                <div className="font-mono text-xs font-semibold text-slate-100">
                  {tr.rankUnitChars(progress.safeStats.total_chars)}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-2">
              <Bookmark className="h-3.5 w-3.5 text-indigo-400" />
              <div>
                <div className="text-[10px] text-slate-500">{tr.rankStatFootnotes}</div>
                <div className="font-mono text-xs font-semibold text-slate-100">
                  {tr.rankUnitCount(progress.safeStats.total_footnotes)}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-2">
              <Folder className="h-3.5 w-3.5 text-indigo-400" />
              <div>
                <div className="text-[10px] text-slate-500">{tr.rankStatFolders}</div>
                <div className="font-mono text-xs font-semibold text-slate-100">
                  {tr.rankUnitCount(progress.safeStats.total_folders)}
                </div>
              </div>
            </div>
          </div>

          {/* 13-tier roadmap */}
          <div className="mt-3 border-t border-slate-800 pt-2.5">
            <div className="mb-1.5 text-[11px] font-medium text-slate-400">
              {tr.rankRoadmap}
            </div>
            <div className="max-h-40 space-y-1 overflow-y-auto pr-1">
              {LIBRARY_TIERS.map((tier) => {
                const unlocked = progress.score >= tier.minScore;
                const isCurrent = tier.level === progress.currentTier.level;
                return (
                  <div
                    key={tier.level}
                    className={`flex items-center justify-between rounded-md px-2 py-1 text-[11px] ${
                      isCurrent
                        ? 'bg-indigo-600/20 text-indigo-200 ring-1 ring-indigo-500/40'
                        : unlocked
                          ? 'text-slate-300'
                          : 'text-slate-500'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      {unlocked ? (
                        <Check className="h-3 w-3 text-emerald-400" />
                      ) : (
                        <span className="inline-block h-1.5 w-1.5 rounded-full bg-slate-700 mx-0.5" />
                      )}
                      <span className="font-mono text-[10px] opacity-75">
                        Lv.{tier.level}
                      </span>
                      <span className={isCurrent ? 'font-semibold' : ''}>
                        {tierName(tr, tier.level)}
                      </span>
                    </div>
                    <span className="font-mono text-[10px] opacity-70">
                      {tier.minScore.toLocaleString(dateLocale())} pt
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
