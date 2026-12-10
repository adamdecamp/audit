import { useState } from 'react';
import {
  SyncIdentityReview,
  syncIdentityReviewState,
  type ReviewedSyncNewUser
} from '../app/components/SyncIdentityReview.tsx';
import type { UserRecord } from '../app/domain/tracker-models.ts';

// The Sync identity review as the Sync review window holds it, for tests/sync-identity-review.test.ts: the window
// keeps the reviewed items and shows whether they can be applied.

export function IdentityReviewWindow(props: {
  items: ReviewedSyncNewUser[];
  users: UserRecord[];
  onItems?: (items: ReviewedSyncNewUser[]) => void;
}) {
  const [items, setItems] = useState(props.items);
  const { existingEmails, selectedEmailCounts, valid } = syncIdentityReviewState(
    items,
    props.users,
    email => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
  );
  return (
    <div>
      <SyncIdentityReview
        items={items}
        users={props.users}
        existingEmails={existingEmails}
        selectedEmailCounts={selectedEmailCounts}
        onChange={(id, update) =>
          setItems(current => {
            const next = current.map(item => (item.id === id ? update(item) : item));
            props.onItems?.(next);
            return next;
          })
        }
      />
      <output aria-label="Can apply">{valid ? 'yes' : 'no'}</output>
    </div>
  );
}
