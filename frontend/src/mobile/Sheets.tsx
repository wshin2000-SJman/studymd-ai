import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n/useT.ts';
import { useBackLayer } from './backLayers.ts';

/** A yes/no bottom sheet (used instead of window.confirm). */
export function ConfirmSheet({
  title,
  body,
  confirmLabel,
  danger,
  busy,
  onConfirm,
  onCancel,
}: {
  title: string;
  body?: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const m = useT();
  useBackLayer(busy ? () => {} : onCancel);
  return (
    <div className="mtl-sheet__backdrop" onClick={busy ? undefined : onCancel} data-testid="confirm-sheet">
      <div className="mtl-sheet" role="alertdialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <p className="mtl-sheet__title">{title}</p>
        {body ? <p className="mtl-sheet__body">{body}</p> : null}
        <div className="mtl-sheet__actions">
          <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide" disabled={busy} onClick={onCancel}>
            {m.fileCancel}
          </button>
          <button
            type="button"
            className={`mtl-mobile__btn mtl-mobile__btn--wide ${danger ? 'mtl-mobile__btn--danger' : 'mtl-mobile__btn--primary'}`}
            disabled={busy}
            onClick={onConfirm}
            data-testid="confirm-ok"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** A small sheet with one name field (used instead of window.prompt). */
export function NameSheet({
  title,
  initial = '',
  hint,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  title: string;
  initial?: string;
  hint?: string;
  busy?: boolean;
  error?: string | null;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) {
  const m = useT();
  const [value, setValue] = useState(initial);
  const [empty, setEmpty] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useBackLayer(busy ? () => {} : onCancel);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);
  const submit = () => {
    const name = value.trim();
    if (!name) {
      setEmpty(true);
      return;
    }
    onSubmit(name);
  };
  return (
    <div className="mtl-sheet__backdrop" onClick={busy ? undefined : onCancel} data-testid="name-sheet">
      <form
        className="mtl-sheet"
        role="dialog"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="mtl-sheet__title" htmlFor="mtl-name-input">
          {title}
        </label>
        <input
          id="mtl-name-input"
          ref={input}
          className="mtl-input"
          value={value}
          disabled={busy}
          autoComplete="off"
          autoCapitalize="off"
          enterKeyHint="done"
          onChange={(e) => {
            setValue(e.target.value);
            setEmpty(false);
          }}
          data-testid="name-input"
        />
        {hint ? <p className="mtl-sheet__hint">{hint}</p> : null}
        {empty ? <p className="mtl-sheet__error">{m.fileNameEmpty}</p> : error ? <p className="mtl-sheet__error">{error}</p> : null}
        <div className="mtl-sheet__actions">
          <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide" disabled={busy} onClick={onCancel}>
            {m.fileCancel}
          </button>
          <button type="submit" className="mtl-mobile__btn mtl-mobile__btn--wide mtl-mobile__btn--primary" disabled={busy} data-testid="name-ok">
            {m.fileOk}
          </button>
        </div>
      </form>
    </div>
  );
}
