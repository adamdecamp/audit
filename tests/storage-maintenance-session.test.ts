import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { type StorageMaintenanceContext } from '../app/services/storage-maintenance-session.ts';

// Storage verification and backup restore over a portable system folder, run through the page's storage
// maintenance service with a stub page context and a fake launcher. The stub records what the page is told.

const launcherWindow = {
  __trackerSessionId: 'test-session',
  __trackerAccessMode: 'full' as string | undefined,
  __portableHost: true,
  setInterval,
  clearInterval
};
(globalThis as { window?: unknown }).window = launcherWindow;
const { systemRoots } = await import('../app/services/storage-session.ts');
const { createStorageMaintenanceSession } =
  await import('../app/services/storage-maintenance-session.ts');

const system: SystemRecord = {
  id: 'system-1',
  name: 'Alpha',
  type: 'GSS',
  organization: 'LM',
  archived: false
};
const restoredUser: UserRecord = {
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
  artifacts: []
};

const verification = (saved: string) => ({
  saved,
  backup: '2026-11-30T04:16:50.000Z',
  filename: 'backup-20261130.json',
  auditEntries: 12,
  auditHeadHash: 'b'.repeat(64),
  manifestSha256: 'a'.repeat(64)
});

type Page = {
  health: [string, Record<string, unknown>][];
  finished: unknown[][];
  failed: unknown[][];
  accessMode: unknown[];
  readOnlyRecovery: unknown[];
  sessionState: unknown[];
  users: unknown[];
};

/** A storage maintenance service over a portable root, with a page and launcher the test can inspect. */
function maintenance(
  handlers: Record<string, LauncherHandler>,
  overrides: Partial<StorageMaintenanceContext> = {}
) {
  systemRoots().clear();
  systemRoots().set('system-1', { kind: 'portable', systemId: 'system-1', name: 'SYSTEM' });
  launcherWindow.__trackerAccessMode = 'full';
  const launcher = installFakeLauncher('system-1', { 'audit-batch': () => ({}), ...handlers }),
    page: Page = {
      health: [],
      finished: [],
      failed: [],
      accessMode: [],
      readOnlyRecovery: [],
      sessionState: [],
      users: []
    },
    context: Partial<StorageMaintenanceContext> = {
      accessMode: 'full',
      effectiveSelected: 'system-1',
      sessionId: 'test-session',
      system,
      systems: [system],
      users: [],
      recognitionAliases: [],
      storageHealth: {},
      readOnlyRecovery: null,
      restoreCandidates: [],
      lastActivity: { current: 0 },
      updateHealth: (systemId, update) => void page.health.push([systemId, update]),
      startProcessing: () => undefined,
      updateProcessing: () => undefined,
      finishProcessing: (...args) => void page.finished.push(args),
      failProcessing: (...args) => void page.failed.push(args),
      recordVerificationRecovery: () => undefined,
      setAccessMode: mode => void page.accessMode.push(mode),
      setReadOnlyRecovery: value => void page.readOnlyRecovery.push(value),
      setSessionState: state => void page.sessionState.push(state),
      setSessionMessage: () => undefined,
      setSystems: () => undefined,
      setUsers: users => void page.users.push(users),
      setRecognitionAliases: () => undefined,
      setSelected: () => undefined,
      setModal: () => undefined,
      setSyncText: () => undefined,
      setRestoreSaving: () => undefined,
      writeSystemManifest: async () => ({
        saved: new Date().toISOString(),
        backup: new Date().toISOString(),
        unchanged: false
      }),
      ...overrides
    };
  return {
    page,
    launcher,
    service: createStorageMaintenanceSession(context as StorageMaintenanceContext)
  };
}

const actions = (requests: { method: string; action: string }[]) =>
  requests.map(request => `${request.method} ${request.action}`);

const localSave = '2026-11-30T22:20:06.000Z',
  sharedCopy = '2026-11-30T04:16:49.000Z';

test('Verify Storage keeps the newer local save time instead of the older shared copy', async t => {
  const { page, launcher, service } = maintenance(
    { verify: () => verification(sharedCopy) },
    { storageHealth: { 'system-1': { status: 'healthy', lastSaved: localSave } } }
  );
  t.after(launcher.restore);
  await service.verifyStorage();
  const healthy = page.health.find(([, update]) => update.status === 'healthy');
  assert.equal(healthy?.[0], 'system-1');
  assert.equal(healthy?.[1].lastSaved, localSave);
  assert.equal(healthy?.[1].lastBackup, '2026-11-30T04:16:50.000Z');
  assert.match(String(healthy?.[1].message), /^Verified live database SHA-256 aaaaaaaaaaaa…/);
  assert.equal(page.finished[0]?.[0], 'Storage Verification Complete');
});

test('Verify Storage takes the shared save time when it is newer', async t => {
  const { page, launcher, service } = maintenance(
    { verify: () => verification(localSave) },
    { storageHealth: { 'system-1': { status: 'healthy', lastSaved: sharedCopy } } }
  );
  t.after(launcher.restore);
  await service.verifyStorage();
  const healthy = page.health.find(([, update]) => update.status === 'healthy');
  assert.equal(healthy?.[1].lastSaved, localSave);
});

test('Verify Storage records the verified checksum in the audit log', async t => {
  const { launcher, service } = maintenance({ verify: () => verification(localSave) });
  t.after(launcher.restore);
  await service.verifyStorage();
  const audit = launcher.requests.find(request => request.action === 'audit-batch');
  assert.match(
    JSON.stringify(audit?.body),
    new RegExp(`VERIFY STORAGE: live database SHA-256 ${'a'.repeat(64)}`)
  );
});

test('Verify Storage reports a failed verification without auditing it', async t => {
  const { page, launcher, service } = maintenance({
    verify: () => new Response('The audit chain is broken.', { status: 500 })
  });
  t.after(launcher.restore);
  await service.verifyStorage();
  assert.equal(page.health.at(-1)?.[1].status, 'error');
  assert.equal(page.failed[0]?.[0], 'Storage Verification Failed');
  assert.equal(
    launcher.requests.some(request => request.action === 'audit-batch'),
    false
  );
});

const readOnlyRecovery = {
  accessMode: 'read-only',
  readOnlyRecovery: { systemId: 'system-1' }
} as unknown as Partial<StorageMaintenanceContext>;

const restoredDatabase = () => ({
  systems: [system],
  users: [restoredUser],
  recognitionAliases: []
});

test('a guided Read-Only recovery takes Full Access and the lease before restoring, then verifies', async t => {
  launcherWindow.__trackerAccessMode = 'read-only';
  const { page, launcher, service } = maintenance(
    {
      '/api/session-upgrade': () => ({}),
      'lease-acquire': () => ({ acquired: true }),
      restore: () => restoredDatabase(),
      verify: () => verification(localSave)
    },
    readOnlyRecovery
  );
  t.after(launcher.restore);
  await service.restoreBackup('backup-20261130.json');
  assert.deepEqual(page.failed, []);
  assert.deepEqual(actions(launcher.requests).slice(0, 4), [
    'POST /api/session-upgrade',
    'POST lease-acquire',
    'POST restore',
    'GET verify'
  ]);
  assert.deepEqual(page.accessMode, ['full']);
  assert.deepEqual(page.readOnlyRecovery, [null]);
  const healthy = page.health.find(([, update]) => update.status === 'healthy');
  assert.equal(healthy?.[1].lastSaved, localSave);
  assert.deepEqual(
    (page.users as UserRecord[][]).map(users => users.map(user => user.id)),
    [['user-1']]
  );
  assert.equal(page.finished[0]?.[0], 'Restore Complete');
});

test('a guided recovery that cannot get the lease returns to Read-Only without releasing it', async t => {
  launcherWindow.__trackerAccessMode = 'read-only';
  const { page, launcher, service } = maintenance(
    {
      '/api/session-upgrade': () => ({}),
      '/api/session-downgrade': () => ({}),
      'lease-acquire': () => ({
        acquired: false,
        holder: { actor: 'Other Operator', computer: 'PC-2', startedAtUtc: localSave }
      })
    },
    readOnlyRecovery
  );
  t.after(launcher.restore);
  await service.restoreBackup('backup-20261130.json');
  const sent = actions(launcher.requests);
  assert.equal(sent.includes('POST restore'), false);
  assert.equal(sent.includes('POST lease-release'), false);
  assert.ok(sent.includes('POST /api/session-downgrade'));
  assert.equal(launcherWindow.__trackerAccessMode, 'read-only');
  assert.deepEqual(page.accessMode, ['read-only']);
  assert.deepEqual(page.sessionState, ['active']);
  assert.equal(page.failed[0]?.[0], 'Restore Failed');
});

test('a guided recovery that fails after taking the lease releases it', async t => {
  launcherWindow.__trackerAccessMode = 'read-only';
  const { page, launcher, service } = maintenance(
    {
      '/api/session-upgrade': () => ({}),
      '/api/session-downgrade': () => ({}),
      'lease-acquire': () => ({ acquired: true }),
      'lease-release': () => ({}),
      restore: () => new Response('The snapshot is damaged.', { status: 500 })
    },
    readOnlyRecovery
  );
  t.after(launcher.restore);
  await service.restoreBackup('backup-20261130.json');
  const sent = actions(launcher.requests);
  assert.ok(sent.indexOf('POST lease-release') > sent.indexOf('POST restore'));
  assert.ok(sent.indexOf('POST /api/session-downgrade') > sent.indexOf('POST lease-release'));
  assert.deepEqual(page.accessMode, ['read-only']);
  assert.equal(page.failed[0]?.[0], 'Restore Failed');
});
