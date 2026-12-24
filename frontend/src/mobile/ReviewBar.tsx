import { useT } from '../i18n/useT.ts';
import type { ReviewRating } from '../api/client.ts';

/** The three ratings at the bottom of the reader while reviewing. */
export default function ReviewBar({ busy, onRate }: { busy: boolean; onRate: (rating: ReviewRating) => void }) {
  const m = useT();
  const buttons: { rating: ReviewRating; label: string }[] = [
    { rating: 'remember', label: m.reviewRemember },
    { rating: 'fuzzy', label: m.reviewFuzzy },
    { rating: 'know', label: m.reviewKnow },
  ];
  return (
    <div className="mtl-reviewbar" role="group" aria-label={m.reviewBarLabel} data-testid="review-bar">
      {buttons.map((b) => (
        <button
          key={b.rating}
          type="button"
          className="mtl-reviewbar__btn"
          data-rating={b.rating}
          disabled={busy}
          onClick={() => onRate(b.rating)}
        >
          {b.label}
        </button>
      ))}
    </div>
  );
}
