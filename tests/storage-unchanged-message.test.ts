import assert from 'node:assert/strict';
import test from 'node:test';
import { codeMatch } from './code-match.ts';

import { readPageSource } from './page-source.ts';

const page = readPageSource();

test('a save with nothing new does not suggest that saved changes were published', () => {
  // A later no-op save replaced "Changes are saved locally" while changes still awaited Commit Session.
  assert.ok(!page.includes("'Local working database is unchanged.'"));
  codeMatch(
    page,
    /result\.unchanged\?'No new changes to save\. Changes already saved locally are published by Commit Session or Log Off\.'/
  );
});
