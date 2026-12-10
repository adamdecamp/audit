import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { type FolderMappingContext } from '../app/services/folder-mapping.ts';

// Mapping an information system folder through the portable launcher, run through the page's folder-mapping service
// with a stub page context and a fake launcher. Launcher requests and page calls go into one ordered event list.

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
const { createFolderMapping } = await import('../app/services/folder-mapping.ts');
console.error = () => undefined;

const alpha: SystemRecord = {
  id: 'system-1',
  name: 'Alpha',
  type: 'GSS',
  organization: 'LM',
  archived: false
};
const bravo: SystemRecord = { ...alpha, id: 'system-2', name: 'Bravo' };
const jacob: UserRecord = {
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
const verification = {
  saved: '2026-11-30T22:20:06.000Z',
  backup: '2026-11-30T04:16:50.000Z',
  filename: 'backup-20261130.json',
  auditEntries: 12,
  auditHeadHash: 'b'.repeat(64),
  manifestSha256: 'a'.repeat(64)
};
const folderOf = (system: SystemRecord, users: UserRecord[] = []) => ({
  selection: 'selection-1',
  folderName: `${system.name} folder`,
  manifest: { systems: [system], users, recognitionAliases: [] }
});

/** The launcher's answers for a folder that maps cleanly in Full Access. */
const healthyFolder = (selected: object): Record<string, LauncherHandler> => ({
  select: () => selected,
  'select-readonly': () => selected,
  'select-confirm': () => ({ folderName: 'Confirmed folder' }),
  'lease-acquire': () => ({ acquired: true }),
  'lease-release': () => ({}),
  verify: () => verification
});

let launcherRequests: { action: string; query: URLSearchParams }[] = [];

/** A folder-mapping service with a page and launcher the test can inspect. */
function folderMapping(
  t: { after: (fn: () => void) => void },
  handlers: Record<string, LauncherHandler>,
  overrides: Partial<FolderMappingContext> = {},
  open?: SystemRecord
) {
  systemRoots().clear();
  launcherWindow.__activeSystemId = undefined;
  if (open) {
    systemRoots().set(open.id, { kind: 'portable', systemId: open.id, name: 'Open folder' });
    launcherWindow.__activeSystemId = open.id;
  }
  const events: string[] = [],
    audits: string[] = [],
    states: string[] = [],
    selected: string[] = [],
    health: Record<string, unknown>[] = [],
    recoveries: unknown[][] = [],
    answer: Record<string, LauncherHandler> = {};
  for (const path of ['audit-batch', 'error-report', ...Object.keys(handlers)])
    answer[path] = request => {
      events.push(`${request.method} ${request.action}`);
      if (request.action === 'audit-batch') audits.push(...(request.body as string[]));
      return handlers[path] ? handlers[path](request) : {};
    };
  // Requests go to the provisional storage id until the folder is mapped, so answer every system alike.
  const launcher = installFakeLauncher('*', answer);
  launcherRequests = launcher.requests;
  t.after(launcher.restore);
  const context: Partial<FolderMappingContext> = {
    accessMode: 'full',
    effectiveSelected: 'system-1',
    sessionId: 'test-session',
    sessionState: open ? 'active' : 'unmapped',
    systems: [alpha, bravo],
    users: [],
    syncAbort: { current: null },
    lastActivity: { current: 0 },
    setSystems: () => undefined,
    setUsers: () => void events.push('set users'),
    setRecognitionAliases: () => undefined,
    setSelected: id => void selected.push(id as string),
    setFolderNames: () => undefined,
    setSessionState: state => void states.push(state as string),
    setSessionMessage: () => undefined,
    updateHealth: (_systemId, update) => void health.push(update),
    recordVerificationRecovery: () => undefined,
    presentLastLogon: () => undefined,
    activateReadOnlyRecovery: async (...args) => void recoveries.push(args),
    offerLegacyWorkspaceRecovery: async () => false,
    writeSystemManifest: async (_root, systemId) => {
      events.push(`write manifest ${systemId}`);
      return { saved: verification.saved, backup: verification.backup, unchanged: false };
    },
    publishSystemWorkspace: async (_root, systemId) => {
      events.push(`publish ${systemId}`);
      return { saved: verification.saved };
    },
    ...overrides
  };
  return {
    events,
    audits,
    states,
    selected,
    health,
    recoveries,
    mapFolder: createFolderMapping(context as FolderMappingContext).mapFolder
  };
}

test('a folder for the selected system is confirmed, leased, and verified before the session opens', async t => {
  const run = folderMapping(t, healthyFolder(folderOf(alpha, [jacob])));
  const mapped = await run.mapFolder();
  assert.deepEqual(run.events.slice(0, 5), [
    'POST select',
    'POST select-confirm',
    'set users',
    'POST lease-acquire',
    'GET verify'
  ]);
  assert.equal(mapped?.systemId, 'system-1');
  assert.equal(rootFor('system-1')?.name, 'Confirmed folder');
  assert.equal(launcherWindow.__activeSystemId, 'system-1');
  assert.deepEqual(run.selected, ['system-1']);
  assert.deepEqual(run.states, ['active']);
  assert.match(
    run.audits[0],
    /^MAP SYSTEM FOLDER: Alpha; loaded 1 users; startup integrity verified/
  );
  const verify = launcherRequests.find(request => request.action === 'verify');
  assert.equal(verify?.query.get('audit'), 'startup');
});

test('remapping the open system’s own folder does not leave it first', async t => {
  const run = folderMapping(t, healthyFolder(folderOf(alpha)), {}, alpha);
  await run.mapFolder();
  assert.equal(run.events.includes('publish system-1'), false);
  assert.equal(run.events.includes('POST lease-release'), false);
  assert.deepEqual(run.states, ['active']);
});

test('a folder that belongs to another system is refused before it is confirmed', async t => {
  const run = folderMapping(t, healthyFolder(folderOf(bravo)), {}, alpha);
  await run.mapFolder();
  const sent = run.events.filter(event => !/error-report|audit-batch/.test(event));
  assert.deepEqual(sent, ['POST select']);
  assert.equal(rootFor('system-1')?.name, 'Open folder', 'the open session stays mapped');
  assert.deepEqual(run.states, []);
  assert.deepEqual(run.health, []);
});

test('a new, empty folder is initialized for the selected system and opens it', async t => {
  const run = folderMapping(t, healthyFolder({ selection: 'selection-1', folderName: 'New' }));
  await run.mapFolder();
  assert.deepEqual(run.events.slice(0, 5), [
    'POST select',
    'POST select-confirm',
    'POST lease-acquire',
    'write manifest system-1',
    'publish system-1'
  ]);
  assert.deepEqual(run.selected, ['system-1']);
  assert.deepEqual(run.states, ['active']);
});

test('an empty folder with no information system selected is refused before it is confirmed', async t => {
  const run = folderMapping(t, healthyFolder({ selection: 'selection-1', folderName: 'New' }), {
    effectiveSelected: ''
  });
  await run.mapFolder();
  assert.equal(run.events.includes('POST select-confirm'), false);
  assert.deepEqual(run.states, []);
});

test('a folder the launcher will not confirm leaves the open session untouched', async t => {
  const run = folderMapping(
    t,
    {
      ...healthyFolder(folderOf(alpha)),
      'select-confirm': () => new Response('The selection expired.', { status: 410 })
    },
    { effectiveSelected: 'system-1' },
    bravo
  );
  await run.mapFolder();
  assert.equal(run.events.includes('publish system-2'), false);
  assert.equal(run.events.includes('POST lease-acquire'), false);
  assert.equal(rootFor('system-2')?.name, 'Open folder');
  assert.deepEqual(run.states, []);
});

test('mapping another system publishes the open one and releases its lease after the new folder is confirmed', async t => {
  const run = folderMapping(t, healthyFolder(folderOf(alpha)), {}, bravo);
  await run.mapFolder();
  assert.deepEqual(run.events.slice(0, 5), [
    'POST select',
    'POST select-confirm',
    'publish system-2',
    'POST audit-batch',
    'POST lease-release'
  ]);
  assert.equal(
    run.audits[0],
    'FULL ACCESS SYSTEM SWITCH: local workspace published before leaving system Bravo'
  );
  assert.equal(launcherWindow.__activeSystemId, 'system-1');
});

test('a mapped system whose session is not active is not published when another is mapped', async t => {
  const run = folderMapping(t, healthyFolder(folderOf(alpha)), { sessionState: 'blocked' }, bravo);
  await run.mapFolder();
  assert.equal(run.events.includes('publish system-2'), false);
  assert.deepEqual(run.states, ['active']);
});

test('a confirmed folder whose open system cannot be published is reported as a failed mapping', async t => {
  const run = folderMapping(
    t,
    healthyFolder(folderOf(alpha)),
    {
      publishSystemWorkspace: async () => {
        throw new Error('The shared folder is unavailable.');
      }
    },
    bravo
  );
  await run.mapFolder();
  assert.equal(run.events.includes('POST lease-acquire'), false);
  assert.equal(run.health.at(-1)?.status, 'error');
  assert.deepEqual(run.states, ['unmapped']);
});

test('Read-Only mapping of another system only records leaving the open one', async t => {
  const run = folderMapping(t, healthyFolder(folderOf(alpha)), { accessMode: 'read-only' }, bravo);
  await run.mapFolder();
  assert.deepEqual(run.events.slice(0, 3), [
    'POST select-readonly',
    'POST select-confirm',
    'POST audit-batch'
  ]);
  assert.equal(run.events.includes('POST lease-acquire'), false);
  assert.equal(run.events.includes('POST lease-release'), false);
  assert.deepEqual(run.audits.slice(0, 1), ['READ-ONLY SESSION SWITCH: leaving system Bravo']);
  assert.match(
    run.audits[1],
    /^READ-ONLY SESSION START: Alpha; loaded 0 users; no editor lease acquired/
  );
  assert.equal(run.health.at(-1)?.status, 'healthy');
});

test('a folder whose editor lease is held elsewhere opens in Read-Only recovery', async t => {
  const run = folderMapping(t, {
    ...healthyFolder(folderOf(alpha)),
    'lease-acquire': () => ({
      acquired: false,
      holder: { actor: 'Ann Smith', computer: 'PC-2', startedAtUtc: verification.saved }
    })
  });
  await run.mapFolder();
  assert.equal(run.events.includes('GET verify'), false);
  assert.equal(rootFor('system-1')?.name, 'Confirmed folder');
  assert.deepEqual(run.recoveries[0]?.slice(0, 2), [
    'system-1',
    'Mapped-folder editor lease acquisition failed.'
  ]);
  assert.match(run.audits[0], /^READ-ONLY SESSION START: mapped system opened without Full Access/);
});

test('a failed startup verification releases the lease and opens Read-Only recovery', async t => {
  const run = folderMapping(t, {
    ...healthyFolder(folderOf(alpha)),
    verify: () => new Response('The audit chain is broken.', { status: 500 })
  });
  await run.mapFolder();
  const sent = run.events.filter(event => !/error-report|audit-batch/.test(event));
  assert.deepEqual(sent.slice(-2), ['GET verify', 'POST lease-release']);
  assert.deepEqual(run.recoveries[0]?.slice(0, 2), [
    'system-1',
    'Mapped-folder startup storage verification failed.'
  ]);
  assert.match(
    String(run.recoveries[0]?.[3]),
    /^Full Access was not opened because startup integrity verification failed\. Read-Only Access remains available\./
  );
  assert.deepEqual(run.states, []);
});

test('a mapping failure after the folder is accepted unmaps it', async t => {
  const run = folderMapping(t, {
    ...healthyFolder(folderOf(alpha)),
    'lease-acquire': () => new Response('The launcher is restarting.', { status: 500 })
  });
  await run.mapFolder();
  assert.equal(rootFor('system-1'), undefined);
  assert.equal(run.health.at(-1)?.status, 'error');
  assert.deepEqual(run.states, ['unmapped']);
});

test('a failure after the folder is mapped releases the lease and unmaps it', async t => {
  const run = folderMapping(t, healthyFolder(folderOf(alpha)), {
    presentLastLogon: () => {
      throw new Error('The last logon could not be shown.');
    }
  });
  await run.mapFolder();
  const sent = run.events.filter(event => !/error-report|audit-batch/.test(event));
  assert.equal(sent.at(-1), 'POST lease-release');
  assert.equal(rootFor('system-1'), undefined);
  assert.deepEqual(run.states, ['unmapped']);
});

test('a cancelled folder choice changes nothing', async t => {
  const run = folderMapping(t, { select: () => ({ cancelled: true }) }, {}, bravo);
  await run.mapFolder();
  assert.deepEqual(run.events, ['POST select']);
  assert.deepEqual(run.states, []);
});
