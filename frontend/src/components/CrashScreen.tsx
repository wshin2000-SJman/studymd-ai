import { useRef, useState } from 'react';
import { getLastNote } from '../utils/lastNote';
import { useT } from '../i18n/useT';

export function CrashScreen({ reset }: { reset: () => void }) {
  const tr = useT();
  const note = useRef(getLastNote()).current;
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  const copy = async () => {
    const text = note?.text ?? '';
    try {
      await navigator.clipboard.writeText(text);
      setCopied('ok');
      return;
    } catch {
      /* fall through */
    }
    let ok = false;
    try {
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.select();
        ok = document.execCommand('copy');
      }
    } catch {
      ok = false;
    }
    setCopied(ok ? 'ok' : 'fail');
  };

  return (
    <div className="flex h-screen w-screen flex-col gap-3 bg-slate-950 p-6 text-slate-100">
      <h1 className="text-base font-semibold">{tr.crashTitle}</h1>
      <p className="text-sm text-slate-400">{tr.crashBody}</p>
      {note?.path && <p className="truncate font-mono text-xs text-slate-400">{note.path}</p>}
      <textarea
        ref={areaRef}
        readOnly
        value={note?.text ?? ''}
        className="min-h-0 flex-1 resize-none rounded-lg border border-slate-800 bg-slate-900 p-3 font-mono text-sm text-slate-100"
      />
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => void copy()}
          className="rounded-lg bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white transition hover:bg-indigo-500"
        >
          {tr.crashCopy}
        </button>
        <button
          type="button"
          onClick={() => {
            // Text not copied yet may be gone after the retry: ask first.
            if (copied !== 'ok' && (note?.text ?? '') !== '' && !window.confirm(tr.crashRetryConfirm)) return;
            reset();
          }}
          className="rounded-lg border border-slate-700 px-4 py-1.5 text-sm font-medium text-slate-100 transition hover:bg-slate-800"
        >
          {tr.retry}
        </button>
      </div>
      {copied && (
        <p className="text-xs text-slate-400">
          {copied === 'ok' ? tr.crashCopied : tr.crashCopyFailed}
        </p>
      )}
    </div>
  );
}
