import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryDirectory,
  MemoryFile,
  asDirectoryHandle,
  memoryFolderWith
} from './memory-directory.ts';
import { type UserRecord } from '../app/domain/tracker-models.ts';

// Re-enabling a user returns their newest disabled SAAR from the organization's SAAR Archive to the active SAAR
// folder under its active filename. These tests run that restore against an in-memory system folder.

// Storage writes renew the browser session lease, which reads its session id from the window.
(globalThis as { window?: unknown }).window = { __trackerSessionId: 'test-session' };
const { restoreDisabledSaarForReactivation } = await import('../app/services/evidence-storage.ts');

const archive = 'Organizations/LM/LM Archive/LM SAAR Archive';

const disabledUser = (filenames: string[]): UserRecord => ({
  id: 'user-1',
  systemId: 'system-1',
  organization: 'LM',
  affiliatedOrganizations: [],
  last: 'Brown',
  first: 'Jacob',
  middle: '',
  email: 'jacob.brown@example.com',
  disabled: true,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: filenames.map(filename => ({
    kind: 'SAAR',
    filename,
    path: `${archive}/${filename}`
  }))
});

const fileText = (root: MemoryDirectory, path: string) => {
  const file = root.at(path);
  return file instanceof MemoryFile ? file.text() : undefined;
};

test('re-enabling restores the newest disabled SAAR to the active SAAR folder under its active name', async () => {
  const older = 'Brown_Jacob_(LM)_GEN_SAAR_10JAN2026_DISABLED.pdf.zip',
    newer = 'Brown_Jacob_(LM)_GEN_SAAR_20JAN2026_DISABLED.pdf.zip',
    root = await memoryFolderWith({
      [`${archive}/${older}`]: 'older',
      [`${archive}/${newer}`]: 'newer'
    });
  const result = await restoreDisabledSaarForReactivation(asDirectoryHandle(root), {
    ...disabledUser([older, newer])
  });
  assert.ok('artifact' in result && result.artifact, JSON.stringify(result));
  const active = 'Organizations/LM/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_20JAN2026.pdf.zip';
  assert.equal(result.artifact.filename, 'Brown_Jacob_(LM)_GEN_SAAR_20JAN2026.pdf.zip');
  assert.equal(result.artifact.path, active);
  assert.equal(result.source, `${archive}/${newer}`);
  assert.equal(fileText(root, active), 'newer');
  assert.equal(fileText(root, `${archive}/${newer}`), undefined, 'the archived copy moved');
  assert.equal(fileText(root, `${archive}/${older}`), 'older', 'older history stays archived');
});

test('a disabled SAAR stored as a plain PDF keeps its .pdf extension when restored', async () => {
  const disabled = 'Brown_Jacob_(LM)_GEN_SAAR_20JAN2026_DISABLED.pdf',
    root = await memoryFolderWith({ [`${archive}/${disabled}`]: 'pdf' });
  const result = await restoreDisabledSaarForReactivation(
    asDirectoryHandle(root),
    disabledUser([disabled])
  );
  assert.ok('artifact' in result && result.artifact, JSON.stringify(result));
  assert.equal(result.artifact.filename, 'Brown_Jacob_(LM)_GEN_SAAR_20JAN2026.pdf');
  assert.equal(fileText(root, result.artifact.path!), 'pdf');
});

test('a user with no dated disabled SAAR gets an explanation instead of a restore', async () => {
  const result = await restoreDisabledSaarForReactivation(
    asDirectoryHandle(new MemoryDirectory('SYSTEM')),
    disabledUser(['Brown_Jacob_(LM)_GEN_SAAR_20JAN2026.pdf.zip'])
  );
  assert.ok('error' in result);
  assert.match(result.error ?? '', /No dated disabled SAAR is associated with this user record/);
});

test('a restored SAAR keeps its own account label even when the record shows another role', async () => {
  const disabled = 'Brown_Jacob_(LM)_PRIV_DBA_SAAR_20JAN2026_DISABLED.pdf.zip',
    root = await memoryFolderWith({ [`${archive}/${disabled}`]: 'dba' });
  const result = await restoreDisabledSaarForReactivation(asDirectoryHandle(root), {
    ...disabledUser([disabled]),
    roles: ['General']
  });
  assert.ok('artifact' in result && result.artifact, JSON.stringify(result));
  assert.equal(result.artifact.filename, 'Brown_Jacob_(LM)_PRIV_DBA_SAAR_20JAN2026.pdf.zip');
});

test('an unlabeled disabled SAAR takes its label from the record’s role', async () => {
  const disabled = 'Brown_Jacob_(LM)_SAAR_20JAN2026_DISABLED.pdf.zip',
    root = await memoryFolderWith({ [`${archive}/${disabled}`]: 'saar' });
  const result = await restoreDisabledSaarForReactivation(asDirectoryHandle(root), {
    ...disabledUser([disabled]),
    roles: ['Privileged'],
    privilegedTypes: ['SA']
  });
  assert.ok('artifact' in result && result.artifact, JSON.stringify(result));
  assert.equal(result.artifact.filename, 'Brown_Jacob_(LM)_PRIV_SA_SAAR_20JAN2026.pdf.zip');
});

test('Session Commit runs a queued re-enable restore through the page’s shutdown service', async () => {
  const { createSessionShutdown } = await import('../app/services/session-shutdown.ts');
  const { newPendingEvidenceMove } = await import('../app/domain/pending-evidence-moves.ts');
  const disabled = 'Brown_Jacob_(LM)_GEN_SAAR_20JAN2026_DISABLED.pdf.zip',
    root = await memoryFolderWith({ [`${archive}/${disabled}`]: 'saar' }),
    user = { ...disabledUser([disabled]), disabled: false },
    system = {
      id: 'system-1',
      name: 'Alpha',
      type: 'GSS',
      organization: 'LM',
      archived: false,
      pendingEvidenceMoves: [newPendingEvidenceMove('restore-saar', user, 'Operator')]
    };
  let saved: UserRecord[] = [];
  const service = createSessionShutdown({
    systems: [system],
    users: [user],
    setSystems: () => undefined,
    setUsers: () => undefined,
    writeSystemManifest: async (
      _root: unknown,
      _id: string,
      _systems: unknown,
      users: UserRecord[]
    ) => {
      saved = users;
      return { saved: '', backup: '', unchanged: false };
    }
  } as unknown as Parameters<typeof createSessionShutdown>[0]);
  const result = await service.runQueuedEvidenceMoves(asDirectoryHandle(root), 'system-1');
  const active = 'Organizations/LM/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_20JAN2026.pdf.zip';
  assert.equal(fileText(root, active), 'saar', 'the disabled SAAR is back in the active folder');
  assert.equal(
    result.users[0].artifacts[0].filename,
    'Brown_Jacob_(LM)_GEN_SAAR_20JAN2026.pdf.zip'
  );
  assert.deepEqual(result.systems[0].pendingEvidenceMoves ?? [], []);
  assert.equal(saved[0].artifacts[0].path, active);
});
