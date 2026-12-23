import React, { useEffect, useRef, useState } from 'react';
import { X, ExternalLink, User, Globe, ClipboardCopy } from 'lucide-react';
import logo192 from '../assets/logo-192.png';
import { useT } from '../i18n/useT.ts';
import { getDiagnostics } from '../api/client.ts';

type DiagState =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'copied'; logDir: string }
  | { kind: 'manual'; text: string; logDir: string }
  | { kind: 'failed'; message: string };

/** Clipboard API first, then the old select-and-copy way (some app windows refuse the API). */
async function copyText(text: string, area: HTMLTextAreaElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* fall through */
  }
  if (!area) return false;
  try {
    area.value = text;
    area.focus();
    area.select();
    return document.execCommand('copy');
  } catch {
    return false;
  }
}

/** "진단 정보 복사 / Copy diagnostic info": version, OS, paths, plugins and the last log lines. */
function DiagnosticsButton() {
  const tr = useT();
  const [state, setState] = useState<DiagState>({ kind: 'idle' });
  const scratch = useRef<HTMLTextAreaElement>(null);
  const run = async () => {
    setState({ kind: 'busy' });
    let d: { text: string; log_dir: string };
    try {
      d = await getDiagnostics();
    } catch (err) {
      setState({ kind: 'failed', message: (err as Error).message });
      return;
    }
    const ok = await copyText(d.text, scratch.current);
    setState(ok ? { kind: 'copied', logDir: d.log_dir } : { kind: 'manual', text: d.text, logDir: d.log_dir });
  };
  return (
    <div className="mt-4 text-left">
      <button
        type="button"
        data-testid="diag-copy"
        onClick={() => void run()}
        disabled={state.kind === 'busy'}
        title={tr.diagCopyTip}
        className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-700 py-2 text-xs font-medium text-slate-200 transition hover:bg-slate-800 disabled:opacity-60"
      >
        <ClipboardCopy className="h-3.5 w-3.5" />
        {state.kind === 'busy' ? tr.diagCopying : tr.diagCopy}
      </button>
      <p className="mt-1 text-[11px] leading-snug text-slate-500">{tr.diagCopyTip}</p>
      {/* Off-screen helper for the fallback copy. */}
      <textarea ref={scratch} readOnly aria-hidden tabIndex={-1} className="pointer-events-none fixed -left-[9999px] h-px w-px opacity-0" />
      {state.kind === 'copied' && (
        <p data-testid="diag-status" className="mt-2 text-[11px] text-emerald-400">{tr.diagCopied}</p>
      )}
      {state.kind === 'failed' && (
        <p data-testid="diag-status" className="mt-2 text-[11px] text-rose-400">{tr.diagLoadFailed(state.message)}</p>
      )}
      {state.kind === 'manual' && (
        <>
          <p data-testid="diag-status" className="mt-2 text-[11px] text-amber-300">{tr.diagCopyFailed}</p>
          <textarea
            data-testid="diag-text"
            readOnly
            value={state.text}
            onFocus={(e) => e.currentTarget.select()}
            className="mt-1 h-32 w-full resize-none rounded-md border border-slate-700 bg-slate-950 p-2 font-mono text-[10px] text-slate-200"
          />
        </>
      )}
      {(state.kind === 'copied' || state.kind === 'manual') && (
        <p className="mt-1 break-all text-[11px] text-slate-500">
          {tr.diagLogFolder}: <span className="font-mono">{state.logDir}</span>
        </p>
      )}
    </div>
  );
}

interface AboutModalProps {
  onClose: () => void;
}

export const AboutModal: React.FC<AboutModalProps> = ({ onClose }) => {
  const tr = useT();
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  return (
    <div
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-sm overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 p-6 text-center shadow-2xl"
      >
        <button
          type="button"
          onClick={onClose}
          title={tr.aboutClose}
          className="absolute right-3.5 top-3.5 rounded-md p-1 text-slate-400 transition hover:bg-slate-800 hover:text-slate-200"
        >
          <X className="h-4 w-4" />
        </button>

        {/* Mascot Icon */}
        <div className="mx-auto mb-4 h-36 w-36 overflow-hidden rounded-2xl border-2 border-slate-700/80 shadow-xl">
          <img
            src={logo192}
            alt="My Tiny Library"
            className="h-full w-full object-cover"
          />
        </div>

        {/* App Title */}
        <h2 className="text-lg font-bold tracking-tight text-slate-100">
          My Tiny <span className="text-indigo-400">Library</span>
        </h2>
        <p className="mt-1 text-xs text-slate-400">
          {tr.aboutTagline}
        </p>

        {/* Creator Info Card */}
        <div className="mt-5 space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-left text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-slate-400">
              <User className="h-3.5 w-3.5 text-indigo-400" />
              {tr.aboutCreator}
            </span>
            <span className="font-semibold text-slate-100">Wonseup Shin</span>
          </div>

          <div className="h-px bg-slate-800/80" />

          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-slate-400">
              <Globe className="h-3.5 w-3.5 text-indigo-400" />
              {tr.aboutHomepage}
            </span>
            <a
              href="https://wsshin.vercel.app/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-indigo-400 transition hover:text-indigo-300 hover:underline"
            >
              wsshin.vercel.app
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>

        <DiagnosticsButton />

        <button
          type="button"
          onClick={onClose}
          className="mt-5 w-full rounded-lg bg-indigo-600 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500"
        >
          {tr.aboutClose}
        </button>
      </div>
    </div>
  );
};
