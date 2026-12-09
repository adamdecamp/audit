import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type ArchiveCandidate,
  type PendingSync,
  type SyncCandidate
} from '../app/application/tracker-workflow-types.ts';
import { type UserRecord } from '../app/domain/tracker-models.ts';
import { applySyncReviewToUsers } from '../app/services/sync-apply-records.ts';

// Behavior tests for the record step of applying a Sync review. They run the step itself, so they keep
// passing when its code is reformatted or moved and fail only when what it does to the records changes.

const user = (overrides: Partial<UserRecord> = {}): UserRecord => ({
  id: 'user-1',
  systemId: 'system-1',
  organization: 'Alpha',
  affiliatedOrganizations: [],
  last: 'Doe',
  first: 'Jane',
  middle: '',
  email: 'jane.doe@example.mil',
  disabled: false,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: [],
  ...overrides
});

const candidate = (overrides: Partial<SyncCandidate> = {}): SyncCandidate => ({
  id: 'candidate-1',
  userId: 'user-1',
  kind: 'Cyber Awareness',
  filename: 'Doe_Jane_Cyber_Awareness_2026-01-15.pdf',
  path: 'Organizations/Alpha/Cyber Awareness/Doe_Jane_Cyber_Awareness_2026-01-15.pdf',
  status: 'Current',
  ...overrides
});

const apply = ({
  users = [user()],
  matches = [] as SyncCandidate[],
  compressionResults = new Map<string, { filename: string; path: string }>(),
  compressionNames = new Map<string, string>(),
  archives = [] as ArchiveCandidate[],
  collisionWinners = new Map<
    string,
    { kind: string; filename: string; path: string; incoming: boolean }
  >()
} = {}) => {
  const byUser = new Map<string, SyncCandidate[]>();
  for (const match of matches)
    byUser.set(match.userId, [...(byUser.get(match.userId) ?? []), match]);
  const touchedArtifactKeys = new Set<string>();
  const { structuralUsers } = applySyncReviewToUsers({
    baseUsers: users,
    byUser,
    collisionWinners,
    compressionNames,
    compressionResults,
    newDiscoveries: [],
    pendingSync: { users } as PendingSync,
    successfulArchives: archives,
    touchedArtifactKeys
  });
  return { users: structuralUsers, touchedArtifactKeys };
};

test('an approved update replaces the artifact of its kind and marks it for provenance verification', () => {
  const older = {
      kind: 'Cyber Awareness',
      filename: 'Doe_Jane_Cyber_Awareness_2025-01-10.pdf',
      path: 'Organizations/Alpha/Cyber Awareness/Doe_Jane_Cyber_Awareness_2025-01-10.pdf'
    },
    other = {
      kind: 'SAAR',
      filename: 'Doe_Jane_SAAR_2025-01-10.pdf',
      path: 'Organizations/Alpha/SAAR/x.pdf'
    };
  const { users, touchedArtifactKeys } = apply({
    users: [user({ artifacts: [older, other] })],
    matches: [candidate()]
  });
  assert.deepEqual(users[0].artifacts, [
    other,
    {
      kind: 'Cyber Awareness',
      filename: 'Doe_Jane_Cyber_Awareness_2026-01-15.pdf',
      path: 'Organizations/Alpha/Cyber Awareness/Doe_Jane_Cyber_Awareness_2026-01-15.pdf'
    }
  ]);
  assert.deepEqual([...touchedArtifactKeys], ['user-1:Cyber Awareness']);
});

test('an update whose PDF was compressed records the compressed file at its exact path', () => {
  const match = candidate();
  const { users } = apply({
    matches: [match],
    // Compression results are keyed by the scan path key, which ignores case and slash direction.
    compressionResults: new Map([
      [
        match.path.toUpperCase(),
        {
          filename: 'Doe_Jane_Cyber_Awareness_2026-01-15.zip',
          path: 'Organizations/Alpha/Cyber Awareness/Doe_Jane_Cyber_Awareness_2026-01-15.zip'
        }
      ]
    ])
  });
  assert.deepEqual(users[0].artifacts, [
    {
      kind: 'Cyber Awareness',
      filename: 'Doe_Jane_Cyber_Awareness_2026-01-15.zip',
      path: 'Organizations/Alpha/Cyber Awareness/Doe_Jane_Cyber_Awareness_2026-01-15.zip'
    }
  ]);
});

test('an update applies a detected Official Email and organization, and keeps them otherwise', () => {
  const detected = apply({
    users: [user({ email: '' })],
    matches: [candidate({ email: 'jane.doe@agency.mil', organization: 'Bravo' })]
  }).users[0];
  assert.equal(detected.email, 'jane.doe@agency.mil');
  assert.equal(detected.organization, 'Bravo');
  const kept = apply({ matches: [candidate()] }).users[0];
  assert.equal(kept.email, 'jane.doe@example.mil');
  assert.equal(kept.organization, 'Alpha');
});

test('an archived file leaves the record only when the archive renamed it', () => {
  const stored = {
    kind: 'Cyber Awareness',
    filename: 'Doe_Jane_Cyber_Awareness_2024-01-10.pdf',
    path: 'Organizations/Alpha/Cyber Awareness/Doe_Jane_Cyber_Awareness_2024-01-10.pdf'
  };
  const archive = (currentFilename: string): ArchiveCandidate => ({
    id: 'archive-1',
    userId: 'user-1',
    kind: 'Cyber Awareness',
    filename: stored.filename,
    path: stored.path,
    currentFilename,
    ref: { kind: 'portable', path: stored.path } as unknown as ArchiveCandidate['ref']
  });
  const archived = apply({
    users: [user({ artifacts: [stored] })],
    archives: [archive('Doe_Jane_Cyber_Awareness_2026-01-15.pdf')]
  }).users[0];
  assert.deepEqual(archived.artifacts, []);
  const sameFile = apply({
    users: [user({ artifacts: [stored] })],
    archives: [archive(stored.filename)]
  }).users[0];
  assert.deepEqual(sameFile.artifacts, [stored]);
});

test('a resolved collision keeps the chosen file and records the choice in the history', () => {
  const { users, touchedArtifactKeys } = apply({
    users: [
      user({
        artifacts: [
          {
            kind: 'Cyber Awareness',
            filename: 'old.pdf',
            path: 'Organizations/Alpha/Cyber Awareness/old.pdf'
          }
        ]
      })
    ],
    collisionWinners: new Map([
      [
        'user-1:Cyber Awareness',
        {
          kind: 'Cyber Awareness',
          filename: 'chosen.pdf',
          path: 'Organizations/Alpha/Cyber Awareness/chosen.pdf',
          incoming: true
        }
      ]
    ])
  });
  assert.deepEqual(users[0].artifacts, [
    {
      kind: 'Cyber Awareness',
      filename: 'chosen.pdf',
      path: 'Organizations/Alpha/Cyber Awareness/chosen.pdf'
    }
  ]);
  assert.equal(users[0].changes?.length, 1);
  assert.equal(users[0].changes?.[0].action, 'Resolve evidence filename collision');
  assert.match(users[0].changes?.[0].description ?? '', /the incoming Cyber Awareness file/);
  assert.deepEqual(users[0].changes?.[0].files, ['chosen.pdf']);
  assert.ok(touchedArtifactKeys.has('user-1:Cyber Awareness'));
});

test('users without approved changes keep their evidence', () => {
  const stored = { kind: 'SAAR', filename: 'Doe_Jane_SAAR_2025-01-10.pdf', path: 'x/SAAR.pdf' };
  const { users, touchedArtifactKeys } = apply({ users: [user({ artifacts: [stored] })] });
  assert.deepEqual(users[0].artifacts, [stored]);
  assert.equal(touchedArtifactKeys.size, 0);
});
