import { useT } from '../i18n/useT.ts';
import type { ReviewItem, ReviewMissing } from '../api/client.ts';
import type { NoteSummary } from '../types.ts';
import FileRow, { displayName, kindOf } from './FileRow.tsx';

/**
 * Today's review card on the home screen: due items (oldest due first, as the server sorts them),
 * then entries whose file is gone (greyed, not tappable). Hidden when there is nothing to show.
 */
export default function ReviewCard({
  due,
  missing,
  notes,
  onOpen,
}: {
  due: ReviewItem[];
  missing: ReviewMissing[];
  notes: Map<string, NoteSummary>;
  onOpen: (item: ReviewItem) => void;
}) {
  const m = useT();
  if (due.length === 0 && missing.length === 0) return null;
  return (
    <section className="mtl-card" data-testid="review-card">
      <h2 className="mtl-h2 mtl-card__title">{due.length > 0 ? m.mobileReviewCard(due.length) : m.mobileReviewTitle}</h2>
      <ul className="mtl-list">
        {due.map((i) => {
          const kind = kindOf(i.kind, i.path);
          return (
            <FileRow
              key={i.path}
              path={i.path}
              title={displayName(notes.get(i.path)?.name ?? '', i.path, kind)}
              kind={kind}
              subtitle={m.mobileReviewDaysAgo(i.days_since_last ?? 0)}
              onOpen={() => onOpen(i)}
            />
          );
        })}
        {missing.map((i) => {
          const kind = kindOf(i.kind, i.path);
          return (
            <FileRow key={i.path} path={i.path} title={displayName('', i.path, kind)} kind={kind} missing onOpen={() => {}} />
          );
        })}
      </ul>
    </section>
  );
}
