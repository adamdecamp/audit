import test from 'node:test';
import assert from 'node:assert/strict';
import { asDirectoryHandle, memoryFolderWith } from './memory-directory.ts';
import type { PendingSync, SyncCandidate } from '../app/application/tracker-workflow-types.ts';
import type { UserRecord } from '../app/domain/tracker-models.ts';

// Verified Sync after its moves: each changed record's evidence is re-read from the folder. A file that can't be
// verified holds back only its own update; everything that verified is applied and leaves the review.

(globalThis as { window?: unknown }).window = { __trackerSessionId: 'test-session' };
const { verifyAppliedSyncEvidence } = await import('../app/services/sync-apply-verification.ts');

const saarFolder = 'Organizations/LM/LM SAAR';
const pdf = '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n';
const notified = {
  timestamp: '2026-12-01T00:00:00.000Z',
  actor: 'Operator',
  action: 'Paperwork Notification Draft Prepared',
  description: 'Draft prepared.'
};

function person(id: string, last: string, saar: string, more: Partial<UserRecord> = {}) {
  return {
    id,
    systemId: 'system-1',
    organization: 'LM',
    affiliatedOrganizations: [],
    last,
    first: 'Jacob',
    middle: '',
    email: `${last.toLowerCase()}@example.test`,
    disabled: false,
    roles: ['General'],
    privilegedUsernames: [],
    privilegedTypes: [],
    artifacts: [{ kind: 'SAAR', filename: saar, path: `${saarFolder}/${saar}` }],
    changes: [notified],
    ...more
  } as UserRecord;
}
const candidate = (id: string, userId: string, filename: string): SyncCandidate => ({
  id,
  userId,
  kind: 'SAAR',
  filename,
  path: `${saarFolder}/${filename}`,
  status: 'Ready'
});

test('a file that fails verification holds back only its own update and stays in the review', async () => {
  const brownSaar = 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf',
    graySaar = 'Gray_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf',
    grayOld = 'Gray_Jacob_(LM)_GEN_SAAR_10JAN2026.pdf',
    greenSaar = 'Green_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf',
    root = await memoryFolderWith({ [`${saarFolder}/${brownSaar}`]: pdf });
  const brownBefore = person('u1', 'Brown', 'Brown_Jacob_(LM)_GEN_SAAR_10JAN2026.pdf'),
    grayBefore = person('u2', 'Gray', grayOld),
    brown = person('u1', 'Brown', brownSaar),
    gray = person('u2', 'Gray', graySaar, { email: 'gray.new@example.test' }),
    green = person('u3', 'Green', greenSaar, { changes: [] }),
    candidates = [candidate('c1', 'u1', brownSaar), candidate('c2', 'u2', graySaar)],
    discovery = { id: 'new-u3', record: green, source: greenSaar },
    matchedLeft = { id: 'new-u4', record: person('u4', 'Hale', 'x.pdf'), source: 'x.pdf' };
  const pendingSync = {
    systemId: 'system-1',
    handle: asDirectoryHandle(root),
    mode: 'daily',
    fullRescan: true,
    syncRunIds: [],
    users: [brownBefore, grayBefore],
    evidence: [],
    candidates,
    reactivationCandidates: [],
    disabledStatusUpdates: []
  } as unknown as PendingSync;
  const result = await verifyAppliedSyncEvidence({
    actionTotal: 3,
    approved: new Set(['c1', 'c2']),
    approvedReactivations: new Set(),
    byUser: new Map(),
    collisionEvidenceResults: new Map(),
    collisionResolvedIds: new Set(),
    collisionWinners: new Map(),
    compressedIds: new Set(),
    compressionResults: new Map(),
    matchedDiscoveryRemaining: [matchedLeft],
    matchedEvidenceMoves: [],
    matchedResult: { candidates: [] } as never,
    newDiscoveries: [discovery],
    pendingSync,
    processedActions: 0,
    reworkedPathKeys: new Set(),
    selectedCollisions: [],
    selectedZips: [],
    structuralUsers: [brown, gray, green],
    successfulArchives: [],
    successfulRework: [],
    touchedArtifactKeys: new Set(['u1:SAAR', 'u2:SAAR', 'u3:SAAR']),
    updateProcessing: () => undefined
  });

  assert.deepEqual(
    result.provenanceFailures.map(line => line.slice(0, line.indexOf(': '))),
    [graySaar, greenSaar],
    'each failure names its file'
  );

  const byId = new Map(result.nextUsers.map(user => [user.id, user]));
  assert.deepEqual([...byId.keys()], ['u1', 'u2'], 'a new user whose SAAR failed is not added');
  const savedBrown = byId.get('u1')!,
    savedGray = byId.get('u2')!;
  assert.equal(savedBrown.artifacts[0].filename, brownSaar);
  assert.match(savedBrown.artifacts[0].sha256 ?? '', /^[0-9a-f]{64}$/, 'verified evidence');
  assert.deepEqual(savedBrown.changes, [], 'a verified update clears the notification history');
  assert.deepEqual(
    savedGray.artifacts.map(artifact => artifact.filename),
    [grayOld],
    'the failed SAAR keeps the record as it was'
  );
  assert.equal(savedGray.email, grayBefore.email, 'the failed SAAR’s email is not applied');
  assert.deepEqual(savedGray.changes, [notified], 'an unverified update keeps the history');

  assert.deepEqual(
    result.remainingCandidates.map(item => item.id),
    ['c2'],
    'only the failed update stays in the review'
  );
  assert.deepEqual(
    result.remainingNewUsers,
    [discovery, matchedLeft],
    'a failed new user and an unfinished existing-profile match both stay'
  );
  assert.equal(result.appliedCandidateCount, 1);
  assert.equal(result.appliedNewUserCount, 0);
});
