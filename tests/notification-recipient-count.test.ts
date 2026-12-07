import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { notificationRecipientBatches } from '../app/application/workflow-utils.ts';
import { codeMatch } from './code-match.ts';

test('the notification recipient count matches the batches when addresses differ only in case', () => {
  const source = readFileSync(
    new URL('../app/components/MessageAutomation.tsx', import.meta.url),
    'utf8'
  );
  codeMatch(
    source,
    /recipients=Array\.from\(new Set\(notices\.map\(n=>n\.user\.email\.trim\(\)\.toLowerCase\(\)\)\.filter\(validEmail\)\)\)/
  );
  const emails = ['Pat.Kim@example.test', 'pat.kim@example.test', 'jordan.lee@example.test'];
  const counted = new Set(emails.map(value => value.trim().toLowerCase())).size,
    batched = notificationRecipientBatches(emails).flat().length;
  assert.equal(counted, 2);
  assert.equal(batched, counted);
});
