import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { type SystemRecord } from '../app/domain/tracker-models.ts';
import { type SessionLifecycleContext } from '../app/services/session-lifecycle.ts';

// Session Commit, Log Off, ending a blocked session, and reconnecting, run through the page's session lifecycle
// service with a stub page context and a fake portable launcher. Launcher requests and page calls go into one
// ordered event list, so each test can check what happened and in what order.

const launcherWindow = {
  __trackerSessionId: 'test-session',
  __trackerAccessMode: 'full' as string | undefined,
  __portableHost: true as boolean,
  __activeSystemId: 'system-1' as string | undefined,
  setInterval,
  clearInterval,
  setTimeout
};
(globalThis as { window?: unknown }).window = launcherWindow;
const { systemRoots } = await import('../app/services/storage-session.ts');
const { createSessionLifecycle } = await import('../app/services/session-lifecycle.ts');
console.error = () => undefined;

const system: SystemRecord = {
  id: 'system-1',
  name: 'Alpha',
  type: 'GSS',
  organization: 'LM',
  archived: false
};
const verification = {
  saved: '2026-11-30T22:20:06.000Z',
  backup: '2026-11-30T04:16:50.000Z',
  filename: 'backup-20261130.json',
  auditEntries: 12,
  auditHeadHash: 'b'.repeat(64),
  manifestSha256: 'a'.repeat(64)
};
const sharedManifest = { systems: [system], users: [], recognitionAliases: [] };

/** Launcher paths every test answers; the rest come from each test. */
const launcherPaths = [
  '/api/logoff',
  '/api/shutdown-ready',
  '/api/backup-failed',
  '/api/operation-active',
  '/api/operation-idle',
  'audit-batch',
  'error-report'
];

type Lifecycle = {
  events: string[];
  audits: string[];
  messages: string[];
  states: string[];
  recoveries: unknown[][];
  applied: unknown[];
  context: SessionLifecycleContext;
  syncInProgress: { current: boolean };
  lastActivity: { current: number };
  abort: AbortController;
};

/** A session lifecycle over a portable root, with a page and launcher the test can inspect. */
function lifecycle(
  t: { after: (fn: () => void) => void },
  handlers: Record<string, LauncherHandler> = {},
  overrides: Partial<SessionLifecycleContext> = {},
  { mapped = true }: { mapped?: boolean } = {}
) {
  systemRoots().clear();
  if (mapped)
    systemRoots().set('system-1', { kind: 'portable', systemId: 'system-1', name: 'SYSTEM' });
  launcherWindow.__activeSystemId = mapped ? 'system-1' : undefined;
  const events: string[] = [],
    audits: string[] = [],
    answer: Record<string, LauncherHandler> = {};
  for (const path of [...launcherPaths, ...Object.keys(handlers)])
    answer[path] = request => {
      events.push(`${request.method} ${request.action}`);
      if (request.action === 'audit-batch') audits.push(...(request.body as string[]));
      return handlers[path] ? handlers[path](request) : {};
    };
  const launcher = installFakeLauncher('system-1', answer);
  t.after(launcher.restore);
  const run: Omit<Lifecycle, 'context'> = {
      events,
      audits,
      messages: [],
      states: [],
      recoveries: [],
      applied: [],
      syncInProgress: { current: false },
      lastActivity: { current: 0 },
      abort: new AbortController()
    },
    context: Partial<SessionLifecycleContext> = {
      accessMode: 'full',
      effectiveSelected: 'system-1',
      sessionId: 'test-session',
      sessionState: 'active',
      syncInProgress: run.syncInProgress,
      lastActivity: run.lastActivity,
      syncAbort: { current: run.abort },
      shutdownStarted: { current: false },
      setSessionMessage: message => void run.messages.push(message as string),
      setSessionState: state => void run.states.push(state as string),
      setSessionChangeSummary: () => undefined,
      setModal: () => undefined,
      startProcessing: () =>
        void events.push(`start processing (sync in progress: ${run.syncInProgress.current})`),
      updateProcessing: () => undefined,
      finishProcessing: title => void events.push(`finish ${title}`),
      failProcessing: title => void events.push(`fail ${title}`),
      updateHealth: () => undefined,
      recordVerificationRecovery: () => undefined,
      applyVerifiedSystemManifest: async (_systemId, manifest) => {
        events.push('apply manifest');
        run.applied.push(manifest);
      },
      activateReadOnlyRecovery: async (...args) => void run.recoveries.push(args),
      runQueuedEvidenceMoves: async () => {
        events.push(`run queued moves (sync in progress: ${run.syncInProgress.current})`);
        return { systems: [system], users: [], warnings: [] };
      },
      publishSystemWorkspace: async () => {
        events.push('publish workspace');
        return { saved: verification.saved, publishedFiles: 2, completedFiles: 2 };
      },
      publishForShutdown: async () => {
        events.push('publish for shutdown');
        return { performed: true, result: { saved: verification.saved } };
      },
      releaseLeaseForShutdown: async () => void events.push('release lease for shutdown'),
      ...overrides
    };
  return { ...run, context: context as SessionLifecycleContext };
}

const service = (run: Lifecycle) => createSessionLifecycle(run.context);

test('Full Access Log Off arms launcher shutdown, publishes, releases the lease, then reports shutdown ready', async t => {
  const run = lifecycle(t);
  await service(run).logOff();
  assert.equal(run.abort.signal.aborted, true);
  assert.deepEqual(run.events, [
    'POST /api/logoff',
    'publish for shutdown',
    'POST audit-batch',
    'release lease for shutdown',
    'POST /api/shutdown-ready'
  ]);
  assert.match(run.audits[0], /^FULL ACCESS OPERATOR LOG OFF: local workspace published/);
  assert.match(
    run.messages[0],
    /You may close this window; A\.U\.D\.I\.T\. will finish publishing in the system tray/
  );
  assert.equal(run.messages.at(-1), 'Logoff is complete and the application is closing.');
  assert.deepEqual(run.states, ['logged-off', 'logged-off']);
});

test('Read-Only Log Off records the session end and publishes nothing', async t => {
  const run = lifecycle(t, {}, { accessMode: 'read-only' });
  await service(run).logOff();
  assert.deepEqual(run.events, [
    'POST /api/logoff',
    'POST audit-batch',
    'POST /api/shutdown-ready'
  ]);
  assert.deepEqual(run.audits, ['READ-ONLY SESSION END: operator logoff']);
});

test('with no folder mapped, Log Off publishes and releases nothing', async t => {
  const run = lifecycle(t, {}, { sessionState: 'unmapped' }, { mapped: false });
  await service(run).logOff();
  assert.deepEqual(run.events, ['POST /api/logoff', 'POST /api/shutdown-ready']);
  assert.deepEqual(run.states, ['logged-off', 'logged-off']);
});

test('Log Off does nothing while the session is not active', async t => {
  const run = lifecycle(t, {}, { sessionState: 'blocked' });
  await service(run).logOff();
  assert.deepEqual(run.events, []);
  assert.equal(run.abort.signal.aborted, false);
});

test('Log Off stays blocked when the launcher refuses it', async t => {
  const run = lifecycle(t, {
    '/api/logoff': () => new Response('refused', { status: 409 })
  });
  await service(run).logOff();
  assert.deepEqual(run.events, ['POST /api/logoff']);
  assert.equal(run.context.shutdownStarted.current, false);
  assert.deepEqual(run.states, ['blocked']);
});

test('a failed Log Off publication keeps recovery data and still reports shutdown ready', async t => {
  const run = lifecycle(
    t,
    {},
    {
      publishForShutdown: async () => {
        run.events.push('publish for shutdown');
        throw new Error('The shared folder is unavailable.');
      }
    }
  );
  await service(run).logOff();
  const events = run.events.filter(event => !/error-report|audit-batch/.test(event));
  assert.deepEqual(events, [
    'POST /api/logoff',
    'publish for shutdown',
    'POST /api/backup-failed',
    'POST /api/shutdown-ready'
  ]);
  assert.equal(
    run.messages.at(-1),
    'Background publication was not confirmed. Recovery data remains protected.'
  );
});

test('ending a blocked Full Access session releases the lease and marks the backup failed before shutdown', async t => {
  const run = lifecycle(t, {}, { sessionState: 'blocked' });
  await service(run).endBlockedSession();
  const events = run.events.filter(event => !/error-report|audit-batch/.test(event));
  assert.deepEqual(events, [
    'release lease for shutdown',
    'POST /api/backup-failed',
    'POST /api/logoff',
    'POST /api/shutdown-ready'
  ]);
  assert.equal(run.abort.signal.aborted, true);
  assert.deepEqual(run.states, ['logged-off']);
});

test('Session Commit holds the launcher and the idle guard until it finishes', async t => {
  const run = lifecycle(t);
  await service(run).commitSession();
  assert.deepEqual(run.events, [
    'start processing (sync in progress: true)',
    'POST /api/operation-active',
    'run queued moves (sync in progress: true)',
    'publish workspace',
    'POST audit-batch',
    'finish Session Commit Complete',
    'POST /api/operation-idle'
  ]);
  assert.equal(run.syncInProgress.current, false);
  assert.ok(run.lastActivity.current > 0);
});

test('a failed Session Commit still releases the launcher and the idle guard', async t => {
  let published = 0;
  const run = lifecycle(
    t,
    {},
    {
      publishSystemWorkspace: async () => {
        published = Date.now();
        await new Promise(resolve => setTimeout(resolve, 5));
        throw new Error('The shared folder is unavailable.');
      }
    }
  );
  await service(run).commitSession();
  assert.ok(run.events.includes('fail Session Commit Failed'));
  assert.equal(run.events.at(-1), 'POST /api/operation-idle');
  assert.equal(run.syncInProgress.current, false);
  assert.ok(run.lastActivity.current > published, 'the idle timer restarts only after Commit ends');
});

test('Full Access reconnection reuses the verified manifest', async t => {
  const run = lifecycle(t, {
    'lease-acquire': () => ({ acquired: true }),
    verify: () => ({ ...verification, manifest: sharedManifest })
  });
  await service(run).reconnect();
  assert.deepEqual(run.events.slice(0, 3), ['POST lease-acquire', 'GET verify', 'apply manifest']);
  assert.deepEqual(run.applied, [sharedManifest]);
  assert.deepEqual(run.states, ['active']);
  assert.deepEqual(run.audits, ['FULL ACCESS SESSION RECONNECTED']);
});

test('a failed reconnection verification releases the lease and enters Read-Only recovery', async t => {
  const run = lifecycle(t, {
    'lease-acquire': () => ({ acquired: true }),
    'lease-release': () => ({}),
    verify: () => new Response('The audit chain is broken.', { status: 500 })
  });
  await service(run).reconnect();
  assert.deepEqual(run.events.slice(0, 3), [
    'POST lease-acquire',
    'GET verify',
    'POST lease-release'
  ]);
  assert.equal(run.recoveries.length, 1);
  assert.deepEqual(run.recoveries[0].slice(0, 2), [
    'system-1',
    'Reconnection storage verification failed.'
  ]);
  assert.match(
    String(run.recoveries[0][3]),
    /^Full Access was not reopened because startup integrity verification failed\. Read-Only Access remains available\./
  );
  assert.deepEqual(run.states, []);
});

test('Read-Only reconnection refreshes the shared database before the session becomes active', async t => {
  const run = lifecycle(t, { manifest: () => sharedManifest }, { accessMode: 'read-only' });
  await service(run).reconnect();
  assert.deepEqual(run.events.slice(0, 2), ['GET manifest', 'apply manifest']);
  assert.deepEqual(run.states, ['active']);
  assert.deepEqual(run.audits, ['READ-ONLY SESSION RECONNECTED']);
});

test('Open Local Workspace asks the launcher to show the workspace folder', async t => {
  const run = lifecycle(t, { 'workspace-open': () => ({}) });
  await service(run).openLocalWorkspace();
  assert.deepEqual(run.events, ['POST workspace-open']);
});
