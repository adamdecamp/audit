import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';
import { sha256Hex } from '../app/application/backup-utils.ts';
import { csvRows } from '../app/application/csv-utils.ts';
import { SystemCommitPayloadCache } from '../app/application/system-commit-service.ts';
import type { SessionChangeSummary } from '../app/components/SessionChangeIndicator.tsx';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { type SessionChangeWatchContext } from '../app/services/session-change-watch.ts';

// The session change indicator's status check, run through the page's watch with a stub page context, the page's own
// commit-payload cache, and a fake portable launcher or an in-memory browser folder. Timers are mocked, so the
// check's short delay is stepped through.

(globalThis as { window?: unknown }).window = {
  __trackerSessionId: 'test-session',
  __portableHost: true,
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer)
};
const { systemRoots } = await import('../app/services/storage-session.ts');
const { watchSessionChanges } = await import('../app/services/session-change-watch.ts');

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
const saved = '2026-11-30T22:20:06.000Z';
const portableRoot = { kind: 'portable' as const, systemId: 'system-1', name: 'SYSTEM' };

/** A launcher workspace status for a local workspace with nothing waiting, changed by the overrides. */
const workspaceStatus = (stateHash: string, overrides: object = {}) => ({
  stateHash,
  noChanges: true,
  databaseChangePending: false,
  pendingEvidenceCount: 0,
  interruptedRecovery: false,
  evidenceWorkPending: false,
  saved,
  backup: saved,
  dirty: false,
  metadataCurrent: true,
  ...overrides
});

const settle = async () => {
  for (let index = 0; index < 20; index++) await new Promise(resolve => setImmediate(resolve));
};

const dependencies = { hashState: sha256Hex, buildCsv: csvRows };
const stateHash = async () =>
  (await new SystemCommitPayloadCache().getState([atlas], [jacob], 'system-1', dependencies))
    .stateHash;

/**
 * Starts the watch on a portable root (or the given browser folder) and returns what the indicator showed and what
 * the launcher was asked. `committed` gives the hash the page last saved, from the records' current hash.
 */
async function watch(
  t: TestContext,
  options: {
    status?: LauncherHandler;
    committed?: (hash: string) => string | undefined;
    context?: Partial<SessionChangeWatchContext>;
    browserRoot?: MemoryDirectory;
  } = {}
) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  systemRoots().clear();
  systemRoots().set(
    'system-1',
    options.browserRoot ? asDirectoryHandle(options.browserRoot) : portableRoot
  );
  const launcher = installFakeLauncher('system-1', {
    'workspace-status': options.status ?? (() => new Response('Not expected.', { status: 500 }))
  });
  t.after(launcher.restore);
  const cache = new SystemCommitPayloadCache(),
    summaries: SessionChangeSummary[] = [],
    committedStateHashes = { current: new Map<string, string>() },
    committed = options.committed?.(await stateHash());
  if (committed) committedStateHashes.current.set('system-1', committed);
  const context: SessionChangeWatchContext = {
    accessMode: 'full',
    effectiveSelected: 'system-1',
    sessionState: 'active',
    storageHealth: {},
    systems: [atlas],
    users: [jacob],
    hydrated: true,
    committedStateHashes,
    setSessionChangeSummary: value => void summaries.push(value as SessionChangeSummary),
    systemCommitState: (systems, users, systemId, aliases) =>
      cache.getState(systems, users, systemId, dependencies, aliases),
    ...options.context
  } as SessionChangeWatchContext;
  const stop = watchSessionChanges(context);
  await settle();
  return {
    summaries,
    requests: launcher.requests,
    stop,
    /** Lets the check's delay pass and the check finish. */
    async run() {
      t.mock.timers.tick(450);
      // Hashing the records runs off the main thread, so wait for the check's result rather than a fixed number of turns.
      for (let turn = 0; turn < 10_000 && summaries.at(-1)?.state === 'checking'; turn++)
        await new Promise(resolve => setImmediate(resolve));
    }
  };
}

const statusFrom =
  (overrides: object = {}): LauncherHandler =>
  request =>
    workspaceStatus((request.body as { stateHash: string }).stateHash, overrides);

for (const [reason, context] of [
  ['in Read-Only Access', { accessMode: 'read-only' }],
  ['when the session is not active', { sessionState: 'blocked' }],
  ['before the records are loaded', { hydrated: false }],
  ['without a selected system', { effectiveSelected: '' }]
] as const)
  test(`the indicator is unavailable and the launcher is not asked ${reason}`, async t => {
    const run = await watch(t, {
      status: statusFrom(),
      context: context as Partial<SessionChangeWatchContext>
    });
    await run.run();
    assert.deepEqual(run.summaries, [{ state: 'unavailable' }]);
    assert.deepEqual(run.requests, []);
    assert.equal(run.stop, undefined);
  });

test('the check waits briefly after the records change, and a newer change cancels it', async t => {
  const run = await watch(t, { status: statusFrom() });
  t.mock.timers.tick(449);
  await settle();
  assert.deepEqual(run.summaries, []);
  run.stop?.();
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(run.summaries, []);
  assert.deepEqual(run.requests, []);
});

test('the check sends only the state hash to the local workspace status', async t => {
  const run = await watch(t, { status: statusFrom(), committed: hash => hash });
  await run.run();
  assert.deepEqual(
    run.requests.map(request => [request.method, request.action, request.body]),
    [['POST', 'workspace-status', { stateHash: await stateHash() }]]
  );
  assert.equal(run.summaries[0].state, 'checking');
});

test('the indicator is clean once the records are saved and nothing awaits publication', async t => {
  const run = await watch(t, { status: statusFrom(), committed: hash => hash });
  await run.run();
  assert.deepEqual(run.summaries.at(-1), {
    state: 'clean',
    databaseChangePending: false,
    pendingEvidenceCount: 0,
    interruptedRecovery: false,
    lastCommittedAt: saved,
    message: undefined
  });
});

for (const [reason, committed, overrides, databaseChangePending] of [
  ['the records changed since the last save', () => 'older', {}, true],
  ['the launcher has saves not yet published', (hash: string) => hash, { dirty: true }, true],
  ['the publication metadata is stale', (hash: string) => hash, { metadataCurrent: false }, true],
  [
    'evidence work is waiting',
    (hash: string) => hash,
    { noChanges: false, evidenceWorkPending: true, pendingEvidenceCount: 2 },
    false
  ]
] as const)
  test(`the indicator shows pending changes when ${reason}`, async t => {
    const run = await watch(t, { status: statusFrom(overrides), committed });
    await run.run();
    assert.equal(run.summaries.at(-1)?.state, 'pending');
    assert.equal(run.summaries.at(-1)?.databaseChangePending, databaseChangePending);
  });

test('an older launcher without dirty and metadata flags decides with its own database result', async t => {
  const older =
    (databaseChangePending: boolean): LauncherHandler =>
    request => {
      const status: Record<string, unknown> = workspaceStatus(
        (request.body as { stateHash: string }).stateHash,
        { databaseChangePending, noChanges: !databaseChangePending }
      );
      delete status.dirty;
      delete status.metadataCurrent;
      return status;
    };
  const clean = await watch(t, { status: older(false) });
  await clean.run();
  assert.equal(clean.summaries.at(-1)?.state, 'clean');
  t.mock.timers.reset();
  const pending = await watch(t, { status: older(true), committed: hash => hash });
  await pending.run();
  assert.equal(pending.summaries.at(-1)?.state, 'pending');
});

test('an interrupted publication asks for attention', async t => {
  const run = await watch(t, {
    status: statusFrom({ noChanges: false, interruptedRecovery: true, evidenceWorkPending: true }),
    committed: hash => hash
  });
  await run.run();
  assert.equal(run.summaries.at(-1)?.state, 'attention');
  assert.equal(
    run.summaries.at(-1)?.message,
    'An interrupted publication or file transaction is preserved for recovery.'
  );
});

test('a failed status check leaves the indicator unavailable with the reason', async t => {
  const run = await watch(t, {
    status: () => new Response('The launcher is restarting.', { status: 500 })
  });
  await run.run();
  assert.equal(run.summaries.at(-1)?.state, 'unavailable');
  assert.match(run.summaries.at(-1)?.message ?? '', /restarting/);
});

test('a browser-mapped folder is clean exactly when the records match the last save', async t => {
  const health = { 'system-1': { status: 'healthy' as const, lastSaved: saved } };
  const clean = await watch(t, {
    browserRoot: new MemoryDirectory('SYSTEM'),
    committed: hash => hash,
    context: { storageHealth: health }
  });
  await clean.run();
  assert.deepEqual(clean.summaries.at(-1), {
    state: 'clean',
    databaseChangePending: false,
    pendingEvidenceCount: 0,
    lastCommittedAt: saved
  });
  assert.deepEqual(clean.requests, []);
  t.mock.timers.reset();
  const pending = await watch(t, {
    browserRoot: new MemoryDirectory('SYSTEM'),
    committed: () => 'older'
  });
  await pending.run();
  assert.equal(pending.summaries.at(-1)?.state, 'pending');
  assert.equal(pending.summaries.at(-1)?.databaseChangePending, true);
});
