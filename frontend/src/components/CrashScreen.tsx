import { useRef } from 'react';
import { getLastNote } from '../utils/lastNote';

export const CRASH_TITLE = '화면에 오류가 생겼습니다.';
export const CRASH_BODY =
  '아래는 마지막으로 입력하던 노트 내용입니다. 복사해 둔 뒤 다시 시도하거나 앱을 다시 열어 주세요.';

export function CrashScreen({ reset }: { reset: () => void }) {
  const note = useRef(getLastNote()).current;
  const areaRef = useRef<HTMLTextAreaElement>(null);

  const copy = async () => {
    const text = note?.text ?? '';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.select();
        document.execCommand('copy');
      }
    }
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
          onClick={reset}
          className="rounded-lg border border-slate-700 px-4 py-1.5 text-sm font-medium text-slate-100 transition hover:bg-slate-800"
        >
          다시 시도
        </button>
      </div>
    </div>
  );
}
