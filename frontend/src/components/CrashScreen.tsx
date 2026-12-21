import { useRef, useState } from 'react';
import { getLastNote } from '../utils/lastNote';

export const CRASH_TITLE = '화면에 오류가 생겼습니다.';
export const CRASH_BODY =
  '아래는 마지막으로 입력하던 노트 내용입니다. 복사해 둔 뒤 다시 시도하거나 앱을 다시 열어 주세요.';

export const RETRY_CONFIRM = '복사하지 않은 내용은 사라질 수 있습니다. 다시 시도할까요?';

export function CrashScreen({ reset }: { reset: () => void }) {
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
      <h1 className="text-base font-semibold">{CRASH_TITLE}</h1>
      <p className="text-sm text-slate-400">{CRASH_BODY}</p>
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
          내용 복사
        </button>
        <button
          type="button"
          onClick={() => {
            // Text not copied yet may be gone after the retry: ask first.
            if (copied !== 'ok' && (note?.text ?? '') !== '' && !window.confirm(RETRY_CONFIRM)) return;
            reset();
          }}
          className="rounded-lg border border-slate-700 px-4 py-1.5 text-sm font-medium text-slate-100 transition hover:bg-slate-800"
        >
          다시 시도
        </button>
      </div>
      {copied && (
        <p className="text-xs text-slate-400">
          {copied === 'ok' ? '복사했습니다.' : '복사하지 못했습니다. 글을 직접 선택해 복사해 주세요.'}
        </p>
      )}
    </div>
  );
}
