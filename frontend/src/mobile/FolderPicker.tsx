import { useEffect, useState } from 'react';
import { useT } from '../i18n/useT.ts';
import { listFolders } from '../api/client.ts';
import { useBackLayer } from './backLayers.ts';

/** Bottom sheet listing every folder (and the top folder) to move a file into. */
export default function FolderPicker({
  current,
  busy,
  onPick,
  onCancel,
}: {
  /** The folder the file is in now ('' = top folder): shown, not pickable. */
  current: string;
  busy?: boolean;
  onPick: (folder: string) => void;
  onCancel: () => void;
}) {
  const m = useT();
  const [folders, setFolders] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useBackLayer(busy ? () => {} : onCancel);
  useEffect(() => {
    let alive = true;
    listFolders()
      .then((f) => alive && setFolders([...f].sort((a, b) => a.localeCompare(b))))
      .catch((err) => alive && setError(m.mobileLoadFailed((err as Error).message)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const row = (folder: string, label: string, depth: number) => (
    <li key={folder || '/'}>
      <button
        type="button"
        className="mtl-row__main mtl-picker__row"
        style={{ paddingLeft: 8 + depth * 16 }}
        disabled={busy || folder === current}
        onClick={() => onPick(folder)}
        data-testid="folder-pick"
        data-folder={folder}
      >
        <span className="mtl-row__icon" aria-hidden>
          {folder ? '📁' : '🏠'}
        </span>
        <span className="mtl-row__title">{label}</span>
        {folder === current ? <span className="mtl-row__sub">{m.fileMoveCurrent}</span> : null}
      </button>
    </li>
  );
  return (
    <div className="mtl-sheet__backdrop" onClick={busy ? undefined : onCancel} data-testid="folder-picker">
      <div className="mtl-sheet mtl-sheet--tall" role="dialog" aria-label={m.fileMoveTitle} onClick={(e) => e.stopPropagation()}>
        <p className="mtl-sheet__title">{m.fileMoveTitle}</p>
        {error ? <p>{error}</p> : !folders ? <p>{m.mobileLoading}</p> : null}
        <ul className="mtl-list mtl-picker">
          {row('', m.fileMoveRoot, 0)}
          {(folders ?? []).map((f) => row(f, f.split('/').pop() || f, f.split('/').length))}
        </ul>
        <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide" disabled={busy} onClick={onCancel}>
          {m.fileCancel}
        </button>
      </div>
    </div>
  );
}
