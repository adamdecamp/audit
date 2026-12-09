import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type ScannedEvidence,
  type StorageRoot
} from '../app/application/tracker-workflow-types.ts';
import { type SaarReadResult } from '../app/application/saar-reader.ts';
import { type UserRecord } from '../app/domain/tracker-models.ts';
import { groupSyncIdentities } from '../app/services/sync-identity-groups.ts';
import { matchSyncEvidence } from '../app/services/sync-evidence-matching.ts';
import { type SyncScanResult } from '../app/services/sync-phase-types.ts';

// Behavior tests for the Sync identity and matching steps. They run both steps on a sample scan, so they
// check what a Sync proposes for existing users rather than how the code that proposes it is written.

const root = { name: 'SYSTEM' } as StorageRoot;

const evidence = (path: string): ScannedEvidence => ({
  id: path,
  path,
  filename: path.split('/').at(-1)!,
  ref: { kind: 'portable', systemId: 'system-1', path, name: path.split('/').at(-1)! }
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

const saar = (filename: string) => `Organizations/LM/${filename}`;

/** Runs the identity step and then the matching step, as a Sync does, with a stub SAAR reader. */
async function matchScan(users: UserRecord[], paths: string[], read: Partial<SaarReadResult> = {}) {
  const reads: { filename: string; emailRequired: boolean }[] = [];
  const identities = groupSyncIdentities({
    collisionReviewPaths: new Set(),
    h: root,
    invalidZipPaths: new Set(),
    normalizationCollisionPaths: new Set(),
    organizationFailurePaths: new Set(),
    scanResult: { evidence: paths.map(evidence), rejected: [] } as unknown as SyncScanResult,
    sourceUsers: users,
    systemId: 'system-1'
  });
  const matched = await matchSyncEvidence({
    ...identities,
    collisionIdentityScopes: new Set(),
    controller: new AbortController(),
    h: root,
    readSaarOnce: async (item, _signal, emailRequired) => {
      reads.push({ filename: item.path.split('/').at(-1)!, emailRequired });
      return { email: '', ...read } as SaarReadResult;
    },
    saarReads: new Map(),
    systemId: 'system-1',
    updateProcessing: () => {}
  });
  return { ...identities, ...matched, reads };
}

test('a newer SAAR in the scan becomes an update for the matching user', async () => {
  const result = await matchScan([user()], [saar('Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf')]);
  assert.deepEqual(
    result.candidates.map(({ id, kind, filename, organization }) => ({
      id,
      kind,
      filename,
      organization
    })),
    [
      {
        id: 'user-1:SAAR',
        kind: 'SAAR',
        filename: 'Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf',
        organization: 'LM'
      }
    ]
  );
  assert.deepEqual(result.identityConflicts, []);
});

test('a SAAR for a user without an Official Email reads the email and designation from the form', async () => {
  const filename = 'Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf';
  const result = await matchScan(
    [user({ email: '', artifacts: [{ kind: 'SAAR', filename }] })],
    [saar(filename)],
    { email: 'jacob.brown@example.com', designation: 'CTR' }
  );
  assert.deepEqual(result.reads, [{ filename, emailRequired: true }]);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].email, 'jacob.brown@example.com');
  assert.deepEqual(result.candidates[0].affiliatedOrganizations, ['CTR']);
});

test('a SAAR email that belongs to another user is reported and not applied', async () => {
  const filename = 'Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf';
  const result = await matchScan(
    [
      user({ email: '', artifacts: [{ kind: 'SAAR', filename }] }),
      user({ id: 'user-2', last: 'Other', first: 'Person', email: 'jacob.brown@example.com' })
    ],
    [saar(filename)],
    { email: 'jacob.brown@example.com' }
  );
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(
    result.identityConflicts.map(conflict => conflict.identity),
    ['jacob.brown@example.com']
  );
  assert.match(result.identityConflicts[0].detail, /belongs to another User Directory record/);
});

test('a SAAR update carries the account roles and privileged types its filename shows', async () => {
  const filename = 'Brown_Jacob_(LM)_PRIV_SA_SAAR_27AUG2026.pdf';
  const result = await matchScan(
    [user({ artifacts: [{ kind: 'SAAR', filename }] })],
    [saar(filename)]
  );
  assert.equal(result.candidates.length, 1);
  assert.deepEqual(result.candidates[0].roles, ['Privileged']);
  assert.deepEqual(result.candidates[0].privilegedTypes, ['SA']);
});

test('an active SAAR newer than the disable proposes reactivation of a Disabled user', async () => {
  const result = await matchScan(
    [
      user({
        disabled: true,
        artifacts: [{ kind: 'SAAR', filename: 'Brown_Jacob_(LM)_GEN_SAAR_20AUG2026_DISABLED.pdf' }]
      })
    ],
    [saar('Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf')]
  );
  assert.deepEqual(result.reactivationCandidates, [
    {
      userId: 'user-1',
      candidateId: 'user-1:SAAR',
      filename: 'Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf',
      userLabel: 'Brown, Jacob',
      activeDate: '2026-08-26',
      disabledDate: '2026-08-20'
    }
  ]);
  assert.deepEqual(
    result.candidates.map(candidate => candidate.id),
    ['user-1:SAAR']
  );
});

test('an active SAAR older than the disable leaves the user Disabled and reports why', async () => {
  const result = await matchScan(
    [
      user({
        disabled: true,
        artifacts: [{ kind: 'SAAR', filename: 'Brown_Jacob_(LM)_GEN_SAAR_28AUG2026_DISABLED.pdf' }]
      })
    ],
    [saar('Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf')]
  );
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.reactivationCandidates, []);
  assert.equal(result.identityConflicts.length, 1);
  assert.match(result.identityConflicts[0].detail, /reactivation was not proposed/);
  assert.match(result.identityConflicts[0].detail, /The account remains Disabled\./);
});

test('duplicate directory records block matching and are reported by identity and email', async () => {
  const result = await matchScan(
    [user(), user({ id: 'user-2' })],
    [saar('Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf')]
  );
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(
    result.identityConflicts.map(conflict => conflict.identity),
    ['Brown, Jacob · LM', 'JACOB.BROWN@EXAMPLE.COM']
  );
});

test('a SAAR for someone not in the directory is set aside for new-user review', async () => {
  const result = await matchScan([user()], [saar('Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf')]);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual([...result.saarGroups.keys()], ['SMITH\0ANN\0LM']);
});
