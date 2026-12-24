import { t } from '../i18n/index.ts';

/** Bottom sheet for one file. Task 11 fills in the actions. */
export default function FileActionSheet({ path, onClose }: { path: string; onClose: () => void }) {
  const m = t();
  return (
    <div className="mtl-sheet__backdrop" onClick={onClose} data-testid="file-sheet">
      <div className="mtl-sheet" role="dialog" aria-label={m.mobileActions} onClick={(e) => e.stopPropagation()}>
        <p className="mtl-sheet__title">{path.split('/').pop()}</p>
        <button type="button" className="mtl-mobile__btn" onClick={onClose}>
          {m.mobileClose}
        </button>
      </div>
    </div>
  );
}
