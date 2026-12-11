import test from 'node:test';
import assert from 'node:assert/strict';
import { syncApplySource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

const apply = syncApplySource();

test('Verified Sync isolates per-file provenance failures and commits successful work', () => {
  // Holding back only the failed updates while applying the rest is run in tests/sync-apply-verification.test.ts, and
  // on the whole page, without the whole apply failing, in tests/page-sync-apply.test.ts.
  assert.match(apply, /current Sync review and Clean Up actions were preserved/);
});

test('a partial verification failure leaves the scan index retryable', () => {
  codeMatch(apply, /if\(!provenanceFailures\.length\)try\{await commitSyncRuns/);
  // The held-back update being offered for retry without rescanning is run in tests/page-sync-apply.test.ts.
});

// Sync review's detected Official Email is rendered in tests/sync-review.test.ts.

test('post-apply cleanup discovery reapplies active-folder and strict-filename gates', () => {
  codeMatch(
    apply,
    /refreshedActiveEvidence=remainingEvidence\.filter\(item=>!insideOrganizationRework\(item\.path\)&&!insideArchiveTree\(item\.path\)&&!insidePermanentSaarArchive\(item\.path\)&&evidenceFilenamePassesStorageGate/
  );
  codeMatch(apply, /duplicateArchiveCandidates\(nextUsers,refreshedActiveEvidence/);
  codeMatch(apply, /selectLoosePdfCleanupCandidates\(refreshedActiveEvidence,nextUsers/);
  codeMatch(apply, /item=>insideActiveOrganizationFolder\(item\.path,pendingSync\.handle\.name\)/);
  codeDoesNotMatch(apply, /duplicateArchiveCandidates\(nextUsers,remainingEvidence/);
  codeDoesNotMatch(apply, /selectLoosePdfCleanupCandidates\(remainingEvidence,nextUsers/);
});

test('Verified Sync automatically compresses only loose PDFs entering the database', () => {
  codeMatch(
    apply,
    /automaticZipIds=automaticDatabaseCompressionCandidateIds\(pendingSync\.zipCandidates,pendingSync\.candidates,approved,newDiscoveries\.map\(item=>item\.record\)\)/
  );
  codeMatch(apply, /selectedZipIds=new Set\(\[\.\.\.zipIds,\.\.\.automaticZipIds\]\)/);
  assert.match(apply, /Compressing Verified PDF Evidence/);
});

test('successful Sync record updates clear temporary paperwork-notification dates', () => {
  codeMatch(apply, /cleanupUpdatedUserIds=new Set/);
  // Clearing the history only for verified updates is run in tests/sync-apply-verification.test.ts.
});
