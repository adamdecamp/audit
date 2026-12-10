import assert from 'node:assert/strict';
import test from 'node:test';
import { notificationRecipientBatches } from '../app/application/workflow-utils.ts';

test('the notification recipient count matches the batches when addresses differ only in case', () => {
  // The Notices window's own count is rendered in tests/message-automation.test.ts.
  const emails = ['Pat.Kim@example.test', 'pat.kim@example.test', 'jordan.lee@example.test'];
  const counted = new Set(emails.map(value => value.trim().toLowerCase())).size,
    batched = notificationRecipientBatches(emails).flat().length;
  assert.equal(counted, 2);
  assert.equal(batched, counted);
});
