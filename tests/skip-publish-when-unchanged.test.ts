import test from 'node:test';
import { readPageSource } from './page-source.ts';
import { codeMatch } from './code-match.ts';

// Session Commit and log-off skip publication when nothing changed. The launcher's own noChanges compares state hashes in
// two different formats and was never true, so publication always ran in full. The skip now uses the same signals as the
// change indicator.
const page = readPageSource();

// The skip itself is checked by running publication in tests/workspace-publication-portable.test.ts.
test('the change indicator and the publication skip agree', () => {
  codeMatch(page, /clean=!databaseChangePending&&!status\.evidenceWorkPending/);
  codeMatch(
    page,
    /committedStateHashes\.current\.get\(effectiveSelected\)!==stateHash\|\|status\.dirty\|\|!status\.metadataCurrent/
  );
});
