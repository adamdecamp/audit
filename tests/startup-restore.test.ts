import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { type SystemRecord } from '../app/domain/tracker-models.ts';
import { type StartupRestoreContext } from '../app/services/startup-restore.ts';
import { emptyLastLogonRecord } from '../app/application/last-logon-utils.ts';

// Restoring the saved folder mapping when the app starts, run through the page's startup-restore step with a stub page
// context and a fake portable launcher. Launcher requests and page calls go into one ordered event list.

const launcherWindow = {
  __trackerSessionId: 'test-session',
  __trackerAccessMode: 'full' as string | undefined,
  __portableHost: true,
  __activeSystemId: undefined as string | undefined,
  setInterval,
  clearInterval,
  setTimeout
};
(globalThis as { window?: unknown }).window = launcherWindow;
const { rootFor, systemRoots } = await import('../app/services/storage-session.ts');
const { restoreSavedMappings } = await import('../app/services/startup-restore.ts');
console.error = () => undefined;

const system = (id: string, name: string, archived = false): SystemRecord => ({
  id,
  name,
  type: 'GSS',
  organization: 'LM',
  archived
});
const alpha = system('system-1', 'Alpha'),
  bravo = system('system-2', 'Bravo');
const mapping = (item: SystemRecord, storageId = `storage-${item.id}`) => ({
  storageId,
  systemId: item.id,
  folderName: `${item.name} folder`,
  manifest: { systems: [item], users: [], recognitionAliases: [] }
});
const verification = {
  saved: '2026-11-30T22:20:06.000Z',
  backup: '2026-11-30T04:16:50.000Z',
  filename: 'backup-20261130.json',
  auditEntries: 12,
  auditHeadHash: 'b'.repeat(64),
  manifestSha256: 'a'.repeat(64)
};
const localCache = { lastSystemId: 'system-1', mappings: [mapping(alpha)] };

/** Answers for a launcher whose saved mapping restores cleanly in Full Access. */
const healthy = (cache: object = localCache): Record<string, LauncherHandler> => ({
  '/api/mappings': () => cache,
  organizations: () => ['LM'],
  'lease-acquire': () => ({ acquired: true }),
  'lease-release': () => ({}),
  verify: () => ({
    ...verification,
    manifest: { systems: [alpha], users: [], recognitionAliases: [] }
  }),
  manifest: () => ({ systems: [alpha], users: [], recognitionAliases: [] }),
  'last-logon': () => emptyLastLogonRecord()
});

/** Runs the startup restore and returns what the page and launcher saw. */
async function restore(
  t: { after: (fn: () => void) => void },
  handlers: Record<string, LauncherHandler>,
  overrides: Partial<StartupRestoreContext> = {}
) {
  systemRoots().clear();
  launcherWindow.__activeSystemId = undefined;
  const events: string[] = [],
    audits: string[] = [],
    states: string[] = [],
    messages: string[] = [],
    selected: string[] = [],
    health: unknown[] = [],
    recoveries: unknown[][] = [],
    answer: Record<string, LauncherHandler> = {};
  for (const path of ['audit-batch', 'error-report', ...Object.keys(handlers)])
    answer[path] = request => {
      const local = request.query.get('local') === '1' ? ' (local cache)' : '';
      if (request.action !== 'error-report')
        events.push(`${request.method} ${request.action}${local}`);
      if (request.action === 'audit-batch') audits.push(...(request.body as string[]));
      return handlers[path] ? handlers[path](request) : {};
    };
  const launcher = installFakeLauncher('*', answer);
  t.after(launcher.restore);
  const context: Partial<StartupRestoreContext> = {
    accessMode: 'full',
    sessionId: 'test-session',
    lastActivity: { current: 0 },
    setSystems: () => undefined,
    setUsers: () => undefined,
    setRecognitionAliases: () => undefined,
    setFolderNames: () => undefined,
    setSelected: id => void selected.push(id as string),
    setSessionState: state => void states.push(state as string),
    setSessionMessage: message => void messages.push(message as string),
    setStorageHealth: update => void health.push(update),
    updateHealth: (_systemId, update) => void health.push(update),
    setSyncOrganizations: () => undefined,
    presentLastLogon: () => undefined,
    recordVerificationRecovery: () => undefined,
    applyVerifiedSystemManifest: async systemId => void events.push(`apply manifest ${systemId}`),
    activateReadOnlyRecovery: async (...args) => void recoveries.push(args),
    offerLegacyWorkspaceRecovery: async () => false,
    ...overrides
  };
  await restoreSavedMappings(context as StartupRestoreContext);
  return {
    events,
    audits,
    states,
    messages,
    selected,
    health,
    recoveries,
    requests: launcher.requests
  };
}

test('Full Access starts from the local cache, then takes the lease and verifies only the selected system', async t => {
  const run = await restore(t, healthy());
  assert.deepEqual(run.events, [
    'GET /api/mappings (local cache)',
    'GET organizations',
    'POST lease-acquire',
    'GET verify',
    'apply manifest system-1',
    'POST audit-batch'
  ]);
  assert.equal(
    run.requests.find(request => request.action === 'verify')?.query.get('audit'),
    'startup'
  );
  assert.deepEqual(run.states, ['starting', 'active']);
  assert.equal(
    run.messages[0],
    'Showing the protected local read cache while the selected shared folder is verified…'
  );
  assert.deepEqual(run.selected, ['system-1']);
  assert.deepEqual(rootFor('system-1'), {
    kind: 'portable',
    systemId: 'storage-system-1',
    name: 'Alpha folder'
  });
  assert.equal(launcherWindow.__activeSystemId, 'system-1');
  assert.match(run.audits[0], /^FULL ACCESS SESSION START: startup health verified/);
});

test('a first-time workstation without a local cache reads the saved mappings from the shared folders', async t => {
  const run = await restore(t, {
    ...healthy(),
    '/api/mappings': request =>
      request.query.get('local') === '1' ? new Response('', { status: 404 }) : localCache
  });
  assert.deepEqual(run.events.slice(0, 3), [
    'GET /api/mappings (local cache)',
    'GET /api/mappings',
    'GET organizations'
  ]);
  assert.deepEqual(run.states, ['active']);
});

test('the last system opens unless it is archived, then the first active one does', async t => {
  const run = await restore(
    t,
    healthy({
      lastSystemId: 'system-1',
      mappings: [mapping(system('system-1', 'Alpha', true)), mapping(bravo)]
    }),
    { applyVerifiedSystemManifest: async () => undefined }
  );
  assert.deepEqual(run.selected, ['system-2']);
  assert.equal(launcherWindow.__activeSystemId, 'system-2');
  assert.equal(rootFor('system-1')?.name, 'Alpha folder', 'archived systems stay mapped');
});

test('Read-Only shows the cache at once, refreshes the shared database, and never takes the lease', async t => {
  const run = await restore(t, healthy(), { accessMode: 'read-only' });
  assert.deepEqual(run.events, [
    'GET /api/mappings (local cache)',
    'GET organizations',
    'GET manifest',
    'apply manifest system-1',
    'GET last-logon',
    'POST audit-batch'
  ]);
  assert.deepEqual(run.states, ['active', 'active']);
  assert.match(run.audits[0], /^READ-ONLY SESSION START: selected saved folder mapping restored/);
});

test('a first-time Read-Only start does not read the shared database twice', async t => {
  const run = await restore(
    t,
    {
      ...healthy(),
      '/api/mappings': request =>
        request.query.get('local') === '1' ? new Response('', { status: 404 }) : localCache
    },
    { accessMode: 'read-only' }
  );
  assert.equal(run.events.includes('GET manifest'), false);
  assert.deepEqual(run.states, ['active']);
});

test('a failed Read-Only refresh keeps the cached status available', async t => {
  const run = await restore(
    t,
    { ...healthy(), manifest: () => new Response('The share is offline.', { status: 404 }) },
    { accessMode: 'read-only' }
  );
  assert.deepEqual(run.states, ['active', 'active']);
  assert.match(
    run.messages.at(-1) ?? '',
    /^Protected cached status remains available in Read-Only mode\./
  );
  assert.equal(run.audits.length, 0);
});

test('a lease held by another operator starts Read-Only recovery without verifying', async t => {
  const run = await restore(t, {
    ...healthy(),
    'lease-acquire': () => ({
      acquired: false,
      holder: { actor: 'Ann Smith', computer: 'PC-2', startedAtUtc: verification.saved }
    })
  });
  assert.equal(run.events.includes('GET verify'), false);
  assert.deepEqual(run.recoveries[0]?.slice(0, 2), [
    'system-1',
    'Full Access editor lease acquisition failed.'
  ]);
  assert.match(
    run.audits[0],
    /^READ-ONLY SESSION START: Full Access was requested, but another operator/
  );
});

test('a failed startup verification releases the lease and starts Read-Only recovery', async t => {
  const run = await restore(t, {
    ...healthy(),
    verify: () => new Response('The audit chain is broken.', { status: 500 })
  });
  const sent = run.events.filter(event => event !== 'POST audit-batch');
  assert.deepEqual(sent.slice(-2), ['GET verify', 'POST lease-release']);
  assert.deepEqual(run.recoveries[0]?.slice(0, 2), [
    'system-1',
    'Startup storage verification failed.'
  ]);
  assert.match(
    String(run.recoveries[0]?.[3]),
    /^Full Access was not opened because startup integrity verification failed\. Read-Only Access remains available\./
  );
  assert.deepEqual(run.states, ['starting']);
});

test('an unreachable shared folder leaves the cached status in Read-Only recovery', async t => {
  const run = await restore(t, {
    ...healthy(),
    organizations: () => new Response('The share is offline.', { status: 404 })
  });
  assert.equal(run.events.includes('POST lease-acquire'), false);
  assert.deepEqual(run.recoveries[0]?.slice(0, 2), [
    'system-1',
    'Shared storage verification failed.'
  ]);
});

test('with no saved mappings, startup changes nothing', async t => {
  const run = await restore(t, { '/api/mappings': () => ({ mappings: [] }) });
  assert.deepEqual(run.events, ['GET /api/mappings (local cache)', 'GET /api/mappings']);
  assert.deepEqual(run.states, []);
  assert.deepEqual(run.selected, []);
});
