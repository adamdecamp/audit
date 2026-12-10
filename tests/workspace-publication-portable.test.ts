import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { sha256Hex } from '../app/application/backup-utils.ts';
import { csvRows } from '../app/application/csv-utils.ts';
import { SystemCommitPayloadCache } from '../app/application/system-commit-service.ts';
import { SaveGenerations } from '../app/application/sync-review-guard.ts';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { type WorkspacePublicationContext } from '../app/services/workspace-publication.ts';

// Saving and publishing a portable system's workspace, run through the page's publication service with a stub page
// context, the page's own commit-payload cache, and a fake portable launcher.

(globalThis as { window?: unknown }).window = {
  __trackerSessionId: 'test-session',
  __portableHost: true,
  setInterval,
  clearInterval,
  setTimeout
};
const { systemRoots } = await import('../app/services/storage-session.ts');
const { createWorkspacePublication } = await import('../app/services/workspace-publication.ts');

const atlas: SystemRecord = {
  id: 'system-1',
  name: 'Atlas',
  type: 'GSS',
  organization: 'LM',
  archived: false
};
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
const root = { kind: 'portable' as const, systemId: 'system-1', name: 'SYSTEM' };
const saved = '2026-11-30T22:20:06.000Z';

/** A launcher workspace status; by default the local workspace has a database change waiting. */
const workspaceStatus = (stateHash: string, overrides: object = {}) => ({
  stateHash,
  noChanges: false,
  databaseChangePending: true,
  pendingEvidenceCount: 0,
  interruptedRecovery: false,
  evidenceWorkPending: false,
  saved,
  backup: saved,
  dirty: true,
  metadataCurrent: true,
  ...overrides
});

/** A publication service over a portable root, with a page and launcher the test can inspect. */
function publication(
  t: { after: (fn: () => void) => void },
  handlers: Record<string, LauncherHandler>,
  committed?: (stateHash: string) => Map<string, string>
) {
  systemRoots().clear();
  systemRoots().set('system-1', root);
  const cache = new SystemCommitPayloadCache(),
    dependencies = { hashState: sha256Hex, buildCsv: csvRows },
    health: { status?: string; message?: string; lastSaved?: string }[] = [],
    applied: unknown[] = [],
    committedStateHashes = { current: new Map<string, string>() },
    launcher = installFakeLauncher('system-1', {
      'audit-batch': () => ({}),
      'lease-renew': () => ({ renewed: true }),
      '/api/backup-dirty': () => ({}),
      '/api/backup-complete': () => ({}),
      ...handlers
    });
  t.after(launcher.restore);
  const context: Partial<WorkspacePublicationContext> = {
    systems: [atlas],
    users: [jacob],
    recognitionAliases: [],
    storageHealth: {},
    saveGenerations: new SaveGenerations(),
    committedStateHashes,
    publicationBySystem: { current: new Map() },
    updateHealth: (_systemId, value) => void health.push(value),
    applyVerifiedSystemManifest: async (_systemId, manifest) => void applied.push(manifest),
    systemCommitPayload: (systems, users, systemId, aliases) =>
      cache.get(systems, users, systemId, dependencies, aliases),
    systemCommitState: (systems, users, systemId, aliases) =>
      cache.getState(systems, users, systemId, dependencies, aliases)
  };
  const stateHash = async () =>
    (await cache.getState([atlas], [jacob], 'system-1', dependencies)).stateHash;
  const prime = async () => {
    if (committed)
      for (const [id, hash] of committed(await stateHash()))
        committedStateHashes.current.set(id, hash);
  };
  return {
    service: createWorkspacePublication(context as WorkspacePublicationContext),
    requests: launcher.requests,
    health,
    applied,
    committedStateHashes,
    stateHash,
    prime
  };
}

const actions = (requests: { method: string; action: string }[]) =>
  requests.map(request => `${request.method} ${request.action}`);

test('a portable save commits the database and CSV together in one launcher request', async t => {
  const run = publication(t, { 'state-commit': () => ({ saved, backup: saved }) });
  const result = await run.service.writeSystemManifest(root, 'system-1');
  assert.deepEqual(actions(run.requests), [
    'POST /api/backup-dirty',
    'POST lease-renew',
    'POST state-commit',
    'POST /api/backup-complete'
  ]);
  const body = run.requests.find(request => request.action === 'state-commit')?.body as {
    database: { users: unknown[] };
    csv: string;
  };
  assert.equal(body.database.users.length, 1);
  assert.match(body.csv, /Brown/);
  assert.equal(result.unchanged, false);
  assert.equal(
    run.health.at(-1)?.message,
    'Changes are saved locally; the shared master will update when the session is committed or logged off.'
  );
});

test('a portable save with nothing new does not suggest that saved changes were published', async t => {
  const run = publication(t, { 'state-commit': () => ({ saved, unchanged: true }) });
  const result = await run.service.writeSystemManifest(root, 'system-1');
  assert.equal(result.unchanged, true);
  assert.equal(
    run.health.at(-1)?.message,
    'No new changes to save. Changes already saved locally are published by Commit Session or Log Off.'
  );
});

test('publication first sends only the state hash to the local workspace status', async t => {
  const run = publication(t, {
    'workspace-status': request =>
      workspaceStatus((request.body as { stateHash: string }).stateHash),
    'workspace-publish': () => ({ saved })
  });
  await run.service.publishSystemWorkspace(root, 'system-1');
  assert.deepEqual(actions(run.requests), ['POST workspace-status', 'POST workspace-publish']);
  assert.deepEqual(run.requests[0].body, { stateHash: await run.stateHash() });
  assert.deepEqual(Object.keys(run.requests[1].body as object), ['database', 'csv']);
});

test('publication is skipped when the records are saved, nothing is unpublished, and no evidence work waits', async t => {
  const run = publication(
    t,
    {
      'workspace-status': request =>
        workspaceStatus((request.body as { stateHash: string }).stateHash, {
          noChanges: true,
          databaseChangePending: false,
          dirty: false
        })
    },
    hash => new Map([['system-1', hash]])
  );
  await run.prime();
  const result = await run.service.publishSystemWorkspace(root, 'system-1');
  assert.deepEqual(actions(run.requests), ['POST workspace-status']);
  assert.equal(result.noChanges, true);
});

for (const [reason, committed, overrides] of [
  [
    'the records changed since the last save',
    () => new Map(),
    { noChanges: true, databaseChangePending: false, dirty: false }
  ],
  [
    'the launcher has unpublished saves',
    (hash: string) => new Map([['system-1', hash]]),
    { dirty: true }
  ],
  [
    'the publication metadata is stale',
    (hash: string) => new Map([['system-1', hash]]),
    { dirty: false, metadataCurrent: false }
  ],
  [
    'evidence work is waiting',
    (hash: string) => new Map([['system-1', hash]]),
    {
      dirty: false,
      databaseChangePending: false,
      evidenceWorkPending: true,
      pendingEvidenceCount: 2
    }
  ]
] as const)
  test(`publication still runs when ${reason}`, async t => {
    const run = publication(
      t,
      {
        'workspace-status': request =>
          workspaceStatus((request.body as { stateHash: string }).stateHash, overrides),
        'workspace-publish': () => ({ saved })
      },
      committed
    );
    await run.prime();
    await run.service.publishSystemWorkspace(root, 'system-1');
    assert.deepEqual(actions(run.requests), ['POST workspace-status', 'POST workspace-publish']);
  });

test('an older launcher without dirty and metadata flags decides with its own no-changes result', async t => {
  const run = publication(t, {
    'workspace-status': request => {
      const status: Record<string, unknown> = workspaceStatus(
        (request.body as { stateHash: string }).stateHash,
        { noChanges: true, databaseChangePending: false }
      );
      delete status.dirty;
      delete status.metadataCurrent;
      return status;
    }
  });
  await run.service.publishSystemWorkspace(root, 'system-1');
  assert.deepEqual(actions(run.requests), ['POST workspace-status']);
});

test('Session Commit reports file progress from the launcher while publishing', async t => {
  let finish: (value: unknown) => void = () => undefined;
  const run = publication(t, {
    'workspace-status': request =>
      workspaceStatus((request.body as { stateHash: string }).stateHash),
    'workspace-progress': () => {
      setTimeout(() => finish({ saved, publishedFiles: 3, completedFiles: 3 }), 10);
      return { active: true, phase: 'publish', processed: 2, total: 5, filename: 'a.pdf.zip' };
    },
    'workspace-publish': () => new Promise(resolve => (finish = resolve))
  });
  const phases: unknown[][] = [];
  await run.service.publishSystemWorkspace(
    root,
    'system-1',
    undefined,
    undefined,
    undefined,
    (...args) => void phases.push(args)
  );
  const progress = phases.find(phase => phase[2] === 2);
  assert.deepEqual(progress?.slice(1), ['Latest file: a.pdf.zip', 2, 5, 'files']);
  assert.deepEqual(
    phases.filter(phase => phase !== progress).map(phase => phase[0]),
    [
      'Checking Local Changes',
      'Preparing Evidence',
      'Publishing to Shared Drive',
      'Verifying Shared Publication',
      'Finalizing Session Commit'
    ]
  );
});

test('a publication already running for the same records is reused, not repeated', async t => {
  const run = publication(t, {
    'workspace-status': request =>
      workspaceStatus((request.body as { stateHash: string }).stateHash),
    'workspace-publish': () => new Promise(resolve => setTimeout(() => resolve({ saved }), 20))
  });
  await Promise.all([
    run.service.publishSystemWorkspace(root, 'system-1'),
    run.service.publishSystemWorkspace(root, 'system-1')
  ]);
  assert.deepEqual(actions(run.requests), ['POST workspace-status', 'POST workspace-publish']);
});

test('a verified manifest returned by the launcher replaces the page records', async t => {
  const manifest = { systems: [atlas], users: [jacob], recognitionAliases: [] };
  const run = publication(t, {
    'workspace-status': request =>
      workspaceStatus((request.body as { stateHash: string }).stateHash),
    'workspace-publish': () => ({ saved, manifest })
  });
  await run.service.publishSystemWorkspace(root, 'system-1');
  assert.deepEqual(run.applied, [manifest]);
});
