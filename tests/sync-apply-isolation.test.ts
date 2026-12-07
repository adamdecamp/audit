import test from 'node:test';
import assert from 'node:assert/strict';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

const page = readPageSource();
const apply = page.slice(
  page.indexOf('async function applyVerifiedSync'),
  page.indexOf('function resetFilters')
);

test('Verified Sync isolates per-file provenance failures and commits successful work', () => {
  codeDoesNotMatch(
    apply,
    /selected evidence file\(s\) could not be verified[\s\S]*?throw new Error/
  );
  codeMatch(apply, /const provenanceFailures=provenanceResult\.failures\.map/);
  codeMatch(apply, /eligibleStructuralUsers=structuralUsers\.filter/);
  codeMatch(
    apply,
    /remainingCandidates=retryableSyncCandidates\(pendingSync\.candidates,matchedResult\.candidates,approved,failedArtifactKeys\)/
  );
  codeMatch(apply, /remainingNewUsers=\[\.\.\.newDiscoveries\.filter/);
  assert.match(apply, /\.\.\.matchedDiscoveryRemaining/);
  assert.match(apply, /current Sync review and Clean Up actions were preserved/);
});

test('a partial verification failure leaves the scan index retryable', () => {
  codeMatch(apply, /if\(!provenanceFailures\.length\)try\{await commitSyncRuns/);
  assert.match(apply, /failed evidence update/);
  assert.match(apply, /available for retry without rescanning/);
});

test('Sync reads SAAR designation for every existing record and applies a missing Official Email', () => {
  codeMatch(
    page,
    /read\?\?=await readSaarOnce\(evidence,controller\.signal,!existing\.email\.trim\(\)\)/
  );
  codeMatch(
    page,
    /read\.designation\?withSaarDesignationAffiliation\(existing\.affiliatedOrganizations,read\.designation\)/
  );
  assert.match(page, /Official Email belongs to another User Directory record/);
  codeMatch(page, /\.\.\.\(detectedEmail\?\{email:detectedEmail\}:\{\}\)/);
  codeMatch(apply, /email=matches\.find\(match=>match\.email\)\?\.email\?\?user\.email/);
  assert.match(page, /Official Email Detected/);
});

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
  assert.match(apply, /compressionResults\.get\(scanPathKey\(match\.path\)\)/);
});

test('successful Sync record updates clear temporary paperwork-notification dates', () => {
  codeMatch(apply, /updatedUserIds=new Set/);
  codeMatch(apply, /cleanupUpdatedUserIds=new Set/);
  codeMatch(
    apply,
    /updatedUserIds\.has\(user\.id\)\?clearComplianceNotificationHistory\(user\):user/
  );
});
