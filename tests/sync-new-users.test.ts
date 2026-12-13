import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type ScannedEvidence,
  type StorageRoot
} from '../app/application/tracker-workflow-types.ts';
import { type SaarReadResult } from '../app/application/saar-reader.ts';
import { defaultRequirementPolicy, evidenceKindsUnder } from '../app/domain/requirement-policy.ts';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { groupSyncIdentities } from '../app/services/sync-identity-groups.ts';
import { matchSyncEvidence } from '../app/services/sync-evidence-matching.ts';
import { proposeSyncNewUsers } from '../app/services/sync-new-users.ts';
import { type SyncScanResult } from '../app/services/sync-phase-types.ts';
import { complianceTimeZoneFor } from '../app/lib/compliance-time-zone.ts';
import { fileInUseReason, isFileInUseError } from '../app/lib/sync-utils.ts';
import { scanPathKey } from '../app/services/system-storage.ts';

// Behavior tests for the Sync new-user step. They run the identity, matching and new-user steps on a sample
// scan, as a Sync does, and check which users the review proposes and which files it sends to Rework.

const root = { name: 'SYSTEM' } as StorageRoot;
const folder = 'Organizations/LM/';
// Supporting evidence proposes a user only when it is dated in the current year of the system's compliance time zone.
const thisYear = Number(
  new Intl.DateTimeFormat('en-US', {
    timeZone: complianceTimeZoneFor('system-1'),
    year: 'numeric'
  }).format(new Date())
);

const evidence = (filename: string): ScannedEvidence => ({
  id: folder + filename,
  path: folder + filename,
  filename,
  ref: { kind: 'portable', systemId: 'system-1', path: folder + filename, name: filename }
});

const user = (overrides: Partial<UserRecord> = {}): UserRecord => ({
  id: 'user-1',
  systemId: 'system-1',
  organization: 'LM',
  affiliatedOrganizations: [],
  last: 'Brown',
  first: 'Jacob',
  middle: '',
  email: 'jacob.brown@example.com',
  disabled: false,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: [],
  ...overrides
});

async function proposeNewUsers(
  users: UserRecord[],
  filenames: string[],
  read: Partial<SaarReadResult> = {},
  rejected: SyncScanResult['rejected'] = [],
  inUsePaths = new Set<string>()
) {
  const scanResult = {
    evidence: filenames.map(evidence),
    rejected
  } as unknown as SyncScanResult;
  const readSaarOnce = async () => ({ email: '', ...read }) as SaarReadResult;
  const identities = groupSyncIdentities({
    collisionReviewPaths: new Set(),
    h: root,
    invalidZipPaths: new Set(),
    normalizationCollisionPaths: new Set(),
    organizationFailurePaths: new Set(),
    scanResult,
    sourceUsers: users,
    systemId: 'system-1'
  });
  const matched = await matchSyncEvidence({
    ...identities,
    collisionIdentityScopes: new Set(),
    controller: new AbortController(),
    h: root,
    readSaarOnce,
    saarReads: new Map(),
    systemId: 'system-1',
    updateProcessing: () => {}
  });
  const proposed = await proposeSyncNewUsers({
    ...identities,
    ...matched,
    collisionCandidates: [],
    collisionIdentityScopes: new Set(),
    controller: new AbortController(),
    h: root,
    inUsePaths,
    invalidZipCorrections: [],
    normalizationCollisionPaths: new Set(),
    readSaarOnce,
    saarReads: new Map(),
    scanResult,
    sourceSystem: { id: 'system-1' } as SystemRecord,
    syncKinds: evidenceKindsUnder(defaultRequirementPolicy),
    systemId: 'system-1',
    updateProcessing: () => {}
  });
  return { ...proposed, identityConflicts: identities.identityConflicts };
}

test('a SAAR for someone new proposes a user with the form email and the supporting evidence', async () => {
  const result = await proposeNewUsers(
    [],
    ['Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf', 'Smith_Ann_(LM)_DoD_Cyber_Cert_26AUG2026.pdf'],
    { email: 'ann.smith@example.com', designation: 'CIV' }
  );
  assert.equal(result.newUsers.length, 1);
  const [proposed] = result.newUsers;
  assert.equal(proposed.source, 'Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf');
  assert.equal(proposed.emailRequired, true);
  assert.equal(proposed.missingOfficialEmail, false);
  assert.equal(proposed.record.email, 'ann.smith@example.com');
  assert.deepEqual(proposed.record.affiliatedOrganizations, ['CIV']);
  assert.deepEqual(proposed.record.roles, ['General']);
  assert.deepEqual(proposed.record.artifacts, [
    {
      kind: 'SAAR',
      filename: 'Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf',
      path: 'Organizations/LM/Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf'
    },
    {
      kind: 'DoD Cyber Cert',
      filename: 'Smith_Ann_(LM)_DoD_Cyber_Cert_26AUG2026.pdf',
      path: 'Organizations/LM/Smith_Ann_(LM)_DoD_Cyber_Cert_26AUG2026.pdf'
    }
  ]);
});

test('a SAAR without an Official Email proposes a user only when manual entry is allowed', async () => {
  const filename = 'Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf';
  const manual = await proposeNewUsers([], [filename], { manualEntryAllowed: true });
  assert.equal(manual.newUsers.length, 1);
  assert.equal(manual.newUsers[0].emailRequired, false);
  assert.equal(manual.newUsers[0].missingOfficialEmail, true);
  assert.equal(manual.newUsers[0].record.email, '');
  const unreadable = await proposeNewUsers([], [filename], {
    error: 'The form could not be read.'
  });
  assert.deepEqual(unreadable.newUsers, []);
  assert.deepEqual(
    unreadable.reworkCandidates.map(({ path, reason }) => ({ path, reason })),
    [{ path: folder + filename, reason: 'The form could not be read.' }]
  );
});

test('a file sent to Rework for two reasons is listed once', async () => {
  const filename = 'Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf';
  const result = await proposeNewUsers([], [filename], { error: 'The form could not be read.' }, [
    {
      filename,
      path: folder + filename,
      reason: 'Rejected by the scan.',
      ref: evidence(filename).ref
    }
  ]);
  assert.deepEqual(
    result.reworkCandidates.map(candidate => candidate.path),
    [folder + filename]
  );
});

test('a new-user SAAR whose email is already in the directory is reported, not proposed', async () => {
  const result = await proposeNewUsers(
    [user({ email: 'ann.smith@example.com' })],
    ['Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf'],
    { email: 'ann.smith@example.com' }
  );
  assert.deepEqual(result.newUsers, []);
  assert.equal(result.identityConflicts.length, 1);
  assert.match(
    result.identityConflicts[0].detail,
    /belongs to a different User Directory identity/
  );
});

test('new-user SAARs that disagree on the account type are reported, not proposed', async () => {
  const result = await proposeNewUsers(
    [],
    ['Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf', 'Smith_Ann_(LM)_PRIV_SA_SAAR_20AUG2026.pdf'],
    { email: 'ann.smith@example.com' }
  );
  assert.deepEqual(result.newUsers, []);
  assert.match(result.identityConflicts[0].detail, /conflicting organizations, roles/);
});

test('a similar existing profile is offered for operator review instead of being matched', async () => {
  const result = await proposeNewUsers(
    [user({ last: 'Smith', first: 'Ann', organization: 'GD', email: '' })],
    ['Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf'],
    { email: 'ann.smith@example.com' }
  );
  assert.equal(result.newUsers.length, 1);
  assert.deepEqual(
    result.newUsers[0].possibleMatches?.map(match => [match.userId, match.reason]),
    [['user-1', 'Exact name match in a different organization']]
  );
});

test('current-year supporting evidence without a SAAR proposes a user, and its kinds set the role', async () => {
  const general = await proposeNewUsers([], [`Smith_Ann_(LM)_DoD_Cyber_Cert_26AUG${thisYear}.pdf`]);
  assert.equal(general.newUsers.length, 1);
  assert.equal(general.newUsers[0].emailRequired, false);
  assert.match(general.newUsers[0].source, /^Supporting evidence: /);
  assert.deepEqual(general.newUsers[0].record.roles, ['General']);
  const privileged = await proposeNewUsers(
    [],
    [
      `Smith_Ann_(LM)_DoD_Cyber_Cert_26AUG${thisYear}.pdf`,
      `Smith_Ann_(LM)_8140_Cert_Memo_26AUG${thisYear}.pdf`
    ]
  );
  assert.deepEqual(privileged.newUsers[0].record.roles, ['Privileged']);
  assert.deepEqual(privileged.newUsers[0].record.privilegedTypes, []);
  const dta = await proposeNewUsers([], [`Smith_Ann_(LM)_DTA_Training_26AUG${thisYear}.pdf`]);
  assert.deepEqual(dta.newUsers[0].record.roles, ['Privileged']);
  assert.deepEqual(dta.newUsers[0].record.privilegedTypes, ['DTA']);
});

test('supporting evidence from an earlier year stays unmatched instead of proposing a user', async () => {
  const filename = `Smith_Ann_(LM)_DoD_Cyber_Cert_26AUG${thisYear - 1}.pdf`;
  const result = await proposeNewUsers([], [filename]);
  assert.deepEqual(result.newUsers, []);
  assert.deepEqual(result.unmatched, [filename]);
});

test('a Windows sharing violation is recognized in a launcher rename error', () => {
  assert.equal(
    isFileInUseError(
      'Normalization failed: The process cannot access the file because it is being used by another process.'
    ),
    true
  );
  assert.equal(isFileInUseError('IOException: sharing violation on Shaw_Vivian.pdf'), true);
  assert.equal(isFileInUseError('HRESULT 0x80070020'), true);
  assert.equal(isFileInUseError('Normalization failed: Access to the path is denied.'), false);
  assert.equal(isFileInUseError('A file with that name already exists.'), false);
  assert.match(fileInUseReason, /PDF viewer or Explorer preview pane/);
  assert.match(fileInUseReason, /run Sync again/);
});

test('a file another program held open is kept out of Rework and the other Clean Up steps', async () => {
  const filename = 'smith ann LM cyber cert.pdf',
    path = folder + filename;
  const rejection = { filename, path, reason: fileInUseReason, ref: evidence(filename).ref };
  const locked = await proposeNewUsers([], [], {}, [rejection], new Set([scanPathKey(path)]));
  assert.deepEqual(locked.reworkCandidates, []);
  assert.ok(locked.excludedCleanupPaths.includes(path));
  const unlocked = await proposeNewUsers([], [], {}, [
    { ...rejection, reason: 'Rejected by the scan.' }
  ]);
  assert.deepEqual(
    unlocked.reworkCandidates.map(candidate => candidate.path),
    [path]
  );
});
