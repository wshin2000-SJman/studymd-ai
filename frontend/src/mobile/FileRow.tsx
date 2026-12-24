import { useRef } from 'react';
import { t } from '../i18n/index.ts';

export type FileKind = 'md' | 'html' | 'pdf';

const ICON: Record<FileKind, string> = { md: '📝', html: '🌐', pdf: '📕' };

export function kindOf(kind: string | undefined, path: string): FileKind {
  if (kind === 'md' || kind === 'html' || kind === 'pdf') return kind;
  const lower = path.toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  return 'md';
}

export function displayName(name: string, path: string, kind: FileKind): string {
  if (kind === 'md') return name || path.split('/').pop() || path;
  return path.split('/').pop() || path;
}

interface Props {
  path: string;
  title: string;
  kind: FileKind;
  subtitle?: string;
  /** Greyed and not tappable. */
  missing?: boolean;
  /** Not needed for a missing row. */
  onOpen?: () => void;
  onMore?: () => void;
}

/** One file line: ≥ 44 px tall, a "⋯" button and long press open the file menu. */
export default function FileRow({ path, title, kind, subtitle, missing, onOpen, onMore }: Props) {
  const m = t();
  const timer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const cancel = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  return (
    <li className="mtl-row" data-testid="file-row" data-path={path} data-missing={missing ? '1' : undefined}>
      <button
        type="button"
        className="mtl-row__main"
        disabled={missing}
        onPointerDown={(e) => {
          longPressed.current = false;
          start.current = { x: e.clientX, y: e.clientY };
          if (!onMore) return;
          cancel();
          timer.current = window.setTimeout(() => {
            longPressed.current = true;
            onMore();
          }, 500);
        }}
        onPointerMove={(e) => {
          const s = start.current;
          if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) cancel();
        }}
        onPointerUp={cancel}
        onPointerLeave={cancel}
        onPointerCancel={cancel}
        onContextMenu={(e) => e.preventDefault()}
        onClick={() => {
          if (longPressed.current) {
            longPressed.current = false;
            return;
          }
          onOpen?.();
        }}
      >
        <span className="mtl-row__icon" aria-hidden>
          {ICON[kind]}
        </span>
        <span className="mtl-row__text">
          <span className="mtl-row__title">{title}</span>
          {missing ? (
            <span className="mtl-row__sub">{m.mobileFileMissing}</span>
          ) : subtitle ? (
            <span className="mtl-row__sub">{subtitle}</span>
          ) : null}
        </span>
      </button>
      {onMore && !missing ? (
        <button type="button" className="mtl-row__more" aria-label={m.mobileActions} onClick={onMore}>
          ⋯
        </button>
      ) : null}
    </li>
  );
}
