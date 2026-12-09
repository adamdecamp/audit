import test from 'node:test';
import { codeDoesNotMatch } from './code-match.ts';

import { readPageSource } from './page-source.ts';

const page = readPageSource();

test('user updates rely on the local-first manifest writer timeout and receipt reconciliation', () => {
  codeDoesNotMatch(
    page,
    /Saving the updated user database and verified backup exceeded the two-minute safety limit/
  );
});

test('user deletion does not reintroduce the obsolete two-minute database wrapper', () => {
  codeDoesNotMatch(
    page,
    /Saving the database after user deletion exceeded the two-minute safety limit/
  );
});
