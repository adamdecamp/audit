import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';
import { changeDescriptionLimit } from '../app/domain/change-description.ts';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { type UserRecordContext } from '../app/services/user-record-session.ts';

// Editing and deleting user records, run through the page's user-record service with a stub page context and an
// in-memory system folder. The stub records what the service saves and which page state it sets.

// Storage writes renew the browser session lease and keep the launcher awake, both through the window.
(globalThis as { window?: unknown }).window = {
  __trackerSessionId: 'test-session',
  setInterval,
  clearInterval
};
const { systemRoots } = await import('../app/services/storage-session.ts');
const { createUserRecordSession } = await import('../app/services/user-record-session.ts');

const saar = {
  kind: 'SAAR',
  filename: 'Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf.zip',
  path: 'Organizations/LM/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf.zip'
};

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
  artifacts: [saar],
  ...overrides
});

const system: SystemRecord = {
  id: 'system-1',
  name: 'Alpha',
  type: 'GSS',
  organization: 'LM',
  archived: false
};

/** A user-record service over the given users, with a page whose state the test can inspect. */
function userRecords(
  users: UserRecord[],
  writeSystemManifest: UserRecordContext['writeSystemManifest'] = async () => ({
    saved: new Date().toISOString(),
    backup: new Date().toISOString(),
    unchanged: false
  })
) {
  systemRoots().clear();
  systemRoots().set('system-1', asDirectoryHandle(new MemoryDirectory('SYSTEM')));
  const page = {
    systems: [system],
    users,
    saved: [] as { systems: SystemRecord[]; users: UserRecord[] }[],
    activeUser: undefined as UserRecord | null | undefined,
    pendingSync: { systemId: 'system-1' } as unknown,
    pendingSyncBySystem: new Map([['system-1', {}]]),
    modal: 'user' as string | null,
    syncInProgress: { current: false },
    lastActivity: { current: 0 }
  };
  const service = createUserRecordSession({
    lastActivity: page.lastActivity,
    pendingSync: page.pendingSync,
    pendingSyncBySystem: { current: page.pendingSyncBySystem },
    setActiveUser: value => {
      page.activeUser = typeof value === 'function' ? value(page.activeUser ?? null) : value;
    },
    setModal: value => {
      page.modal = value;
    },
    setPendingSync: value => {
      page.pendingSync = value;
    },
    setSystems: value => {
      page.systems = typeof value === 'function' ? value(page.systems) : value;
    },
    setUsers: value => {
      page.users = typeof value === 'function' ? value(page.users) : value;
    },
    syncInProgress: page.syncInProgress,
    systems: page.systems,
    users,
    writeSystemManifest: async (root, systemId, systems, nextUsers, ...rest) => {
      page.saved.push({ systems: systems ?? [], users: nextUsers ?? [] });
      return writeSystemManifest(root, systemId, systems, nextUsers, ...rest);
    }
  } as UserRecordContext);
  return { service, page };
}

const edit = (overrides: Partial<UserRecord> = {}) => ({
  last: 'Brown',
  first: 'Jacob',
  middle: '',
  email: 'jacob.brown@example.com',
  organization: 'LM',
  affiliatedOrganizations: [],
  ...overrides
});

const moveWork = (systems: SystemRecord[]) =>
  (systems[0].pendingEvidenceMoves ?? []).map(move => move.work);

test('a name edit is saved with its history and queues the evidence renaming for Session Commit', async () => {
  const jacob = user(),
    { service, page } = userRecords([jacob]);
  const saved = await service.editUserInformation(jacob, edit({ last: 'Browne' }));
  assert.equal(saved.last, 'Browne');
  assert.deepEqual(
    saved.changes?.map(change => change.action),
    ['Edit User Information']
  );
  assert.match(saved.changes![0].description, /^name Brown, Jacob to Browne, Jacob; /);
  assert.equal(page.saved.length, 1);
  assert.deepEqual(moveWork(page.systems), ['relabel-user']);
  assert.equal(page.users[0].last, 'Browne');
  assert.equal(page.activeUser?.last, 'Browne');
  assert.equal(page.pendingSync, null, 'the Sync review for this system is cleared');
  assert.equal(page.pendingSyncBySystem.has('system-1'), false);
  assert.equal(page.syncInProgress.current, false);
  assert.ok(page.lastActivity.current > 0);
});

test('saving a User Record clears its paperwork notification history and keeps the rest', async () => {
  const drafted = {
      timestamp: '2026-11-01T00:00:00.000Z',
      actor: 'operator',
      action: 'Paperwork Notification Draft Prepared',
      description: 'Individual Outlook draft prepared for jacob.brown@example.com.',
      rolesBefore: ['General'],
      rolesAfter: ['General'],
      files: []
    },
    renamed = { ...drafted, action: 'Edit User Information', description: 'name change' },
    jacob = user({ changes: [renamed, drafted] }),
    { service } = userRecords([jacob]);
  const saved = await service.editUserInformation(jacob, edit({ first: 'Jake' }));
  assert.deepEqual(
    saved.changes?.map(change => change.action),
    ['Edit User Information', 'Edit User Information']
  );

  // Saving the User Record any other way, such as with new evidence, clears it too.
  const other = userRecords([jacob]);
  await other.service.saveUser(jacob, 'Upload Evidence');
  assert.deepEqual(
    other.page.saved[0].users[0].changes?.map(change => change.action),
    ['Edit User Information']
  );
});

test('an Official Email edit does not rename evidence files', async () => {
  const jacob = user(),
    { service, page } = userRecords([jacob]);
  const saved = await service.editUserInformation(
    jacob,
    edit({ email: 'jacob.browne@example.com' })
  );
  assert.equal(saved.email, 'jacob.browne@example.com');
  assert.deepEqual(moveWork(page.systems), []);
});

test('a saved Middle Initial never exceeds the 10 characters a stored record allows', async () => {
  const jacob = user(),
    { service } = userRecords([jacob]);
  const saved = await service.editUserInformation(jacob, edit({ middle: 'ABCDEFGHIJKLMNO' }));
  assert.equal(saved.middle, 'ABCDEFGHIJ');
});

test('an edit that matches another record is saved and flagged for duplicate review', async () => {
  const jacob = user(),
    other = user({ id: 'user-2', last: 'Browne', email: 'other@example.com', artifacts: [] }),
    { service } = userRecords([jacob, other]);
  const saved = await service.editUserInformation(jacob, edit({ last: 'Browne' }));
  assert.deepEqual(
    saved.changes?.map(change => change.action),
    ['Edit User Information', 'Flag Possible Duplicate After User Edit']
  );
});

test('every change an edit records fits the stored description limit', async () => {
  const jacob = user(),
    long = (letter: string) => letter.repeat(100),
    other = user({
      id: 'user-2',
      last: long('L'),
      first: long('F'),
      email: 'other@example.com',
      artifacts: []
    }),
    { service } = userRecords([jacob, other]);
  const saved = await service.editUserInformation(
    jacob,
    edit({
      last: long('L'),
      first: long('F'),
      email: `${'e'.repeat(60)}@example.com`,
      affiliatedOrganizations: Array.from({ length: 12 }, (_, index) => `Partner Agency ${index}`)
    })
  );
  assert.equal(saved.changes?.length, 2);
  for (const change of saved.changes ?? [])
    assert.ok(change.description.length <= changeDescriptionLimit, change.action);
  assert.ok(saved.changes![0].description.endsWith('…'), 'the long edit history was cut to fit');
});

test('a failed save leaves the page unchanged and still releases the edit’s hold', async () => {
  const jacob = user(),
    { service, page } = userRecords([jacob], async () => {
      throw new Error('The shared folder refused the write.');
    });
  await assert.rejects(
    service.editUserInformation(jacob, edit({ last: 'Browne' })),
    /refused the write/
  );
  assert.equal(page.users[0].last, 'Brown');
  assert.equal(page.activeUser, undefined);
  assert.equal(page.syncInProgress.current, false);
});

test('deleting a user saves the directory without them and queues their files for the Archive', async () => {
  const jacob = user(),
    ann = user({ id: 'user-2', last: 'Smith', first: 'Ann', email: 'ann@example.com' }),
    { service, page } = userRecords([jacob, ann]);
  await service.deleteUserRecord(jacob, 'Left the program.');
  assert.deepEqual(
    page.saved[0].users.map(item => item.id),
    ['user-2']
  );
  assert.deepEqual(
    page.users.map(item => item.id),
    ['user-2']
  );
  const [move] = page.systems[0].pendingEvidenceMoves ?? [];
  assert.equal(move.work, 'archive-deleted-user');
  assert.deepEqual(move.user?.artifacts, [saar]);
  assert.equal(page.activeUser, null);
  assert.equal(page.modal, null);
  assert.equal(page.pendingSync, null);
});

test('a failed delete leaves the user in the directory', async () => {
  const jacob = user(),
    { service, page } = userRecords([jacob], async () => {
      throw new Error('The shared folder refused the write.');
    });
  await assert.rejects(service.deleteUserRecord(jacob, 'Left the program.'), /refused the write/);
  assert.deepEqual(
    page.users.map(item => item.id),
    ['user-1']
  );
  assert.equal(page.modal, 'user');
});
