import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { type SystemRecord } from '../app/domain/tracker-models.ts';
import { type SessionShutdownContext } from '../app/services/session-shutdown.ts';
import { PortableStorageBusyError } from '../app/lib/portable-request-utils.ts';

// The final save at shutdown: publication and lease release, the inactivity disconnect, and application shutdown,
// run through the page's session-shutdown service with a stub page context and a fake portable launcher. Launcher
// requests and page calls go into one ordered event list.

const launcherWindow = {
  __trackerSessionId: 'test-session',
  __trackerAccessMode: 'full' as string | undefined,
  __portableHost: true,
  __activeSystemId: 'system-1' as string | undefined,
  setInterval,
  clearInterval,
  setTimeout
};
(globalThis as { window?: unknown }).window = launcherWindow;
const { systemRoots } = await import('../app/services/storage-session.ts');
const { createSessionShutdown } = await import('../app/services/session-shutdown.ts');
console.error = () => undefined;

const system: SystemRecord = {
  id: 'system-1',
  name: 'Alpha',
  type: 'GSS',
  organization: 'LM',
  archived: false
};
const root = { kind: 'portable' as const, systemId: 'system-1', name: 'SYSTEM' };
const idle = () => ({ activeStorageRequests: 0, longOperationActive: false });

/** Launcher paths every test answers; the rest come from each test. */
const launcherPaths = [
  '/api/logoff',
  '/api/shutdown-ready',
  '/api/backup-failed',
  '/api/browser-closing',
  '/api/control',
  'lease-release',
  'audit-batch',
  'error-report'
];

/** A session-shutdown service over a portable root, with a page and launcher the test can inspect. */
function shutdown(
  t: { after: (fn: () => void) => void },
  handlers: Record<string, LauncherHandler> = {},
  overrides: Partial<SessionShutdownContext> = {},
  { portableHost = true }: { portableHost?: boolean } = {}
) {
  systemRoots().clear();
  systemRoots().set('system-1', root);
  launcherWindow.__activeSystemId = 'system-1';
  launcherWindow.__portableHost = portableHost;
  const events: string[] = [],
    audits: string[] = [],
    messages: string[] = [],
    states: string[] = [],
    answer: Record<string, LauncherHandler> = {};
  for (const path of [...launcherPaths, ...Object.keys(handlers)])
    answer[path] = request => {
      if (request.action !== 'error-report') events.push(`${request.method} ${request.action}`);
      if (request.action === 'audit-batch') audits.push(...(request.body as string[]));
      if (handlers[path]) return handlers[path](request);
      return request.action === '/api/control' ? idle() : {};
    };
  const launcher = installFakeLauncher('system-1', answer);
  t.after(launcher.restore);
  const abort = new AbortController(),
    context: Partial<SessionShutdownContext> = {
      accessMode: 'full',
      sessionId: 'test-session',
      sessionState: 'active',
      systems: [system],
      users: [],
      syncAbort: { current: abort },
      shutdownStarted: { current: false },
      idleDisconnectPending: { current: false },
      publicationBySystem: { current: new Map() },
      setSessionMessage: message => void messages.push(message as string),
      setSessionState: state => void states.push(state as string),
      setSystems: () => undefined,
      setUsers: () => undefined,
      writeSystemManifest: async () => ({ saved: '', backup: '', unchanged: true }),
      publishSystemWorkspace: async (_root, systemId, systems, _users, signal) => {
        events.push(`publish ${systemId} (${systems?.length} system, signal: ${!!signal})`);
        return { saved: '2026-11-30T22:20:06.000Z' };
      },
      ...overrides
    },
    service = createSessionShutdown(context as SessionShutdownContext);
  return { ...service, events, audits, messages, states, abort, context };
}

test('the final shutdown publication runs the local preflight and reports whether it published', async t => {
  const published = shutdown(t);
  assert.equal((await published.publishForShutdown(root, 'system-1')).performed, true);
  assert.deepEqual(published.events, ['publish system-1 (1 system, signal: true)']);
  const unchanged = shutdown(
    t,
    {},
    {
      publishSystemWorkspace: async () => ({ saved: '', noChanges: true })
    }
  );
  assert.equal((await unchanged.publishForShutdown(root, 'system-1')).performed, false);
});

test('the shutdown lease release asks the launcher to release this session’s lease', async t => {
  const run = shutdown(t);
  await run.releaseLeaseForShutdown(root);
  assert.deepEqual(run.events, ['POST lease-release']);
});

test('the idle disconnect arms shutdown, waits for storage, publishes, audits, releases, then reports ready', async t => {
  const run = shutdown(t);
  await run.disconnectForInactivity('system-1', root);
  assert.deepEqual(run.events, [
    'POST /api/logoff',
    'GET /api/control',
    'publish system-1 (1 system, signal: true)',
    'POST audit-batch',
    'POST lease-release',
    'POST /api/shutdown-ready'
  ]);
  assert.match(run.audits[0], /^FULL ACCESS SESSION IDLE: local workspace published/);
  assert.deepEqual(run.states, ['logged-off']);
  assert.equal(run.context.idleDisconnectPending?.current, false);
});

test('the idle disconnect reuses a publication already running instead of waiting for it', async t => {
  const run = shutdown(
    t,
    {},
    { publicationBySystem: { current: new Map([['system-1', {} as never]]) } }
  );
  await run.disconnectForInactivity('system-1', root);
  assert.equal(run.events.includes('GET /api/control'), false);
  assert.equal(run.events[1], 'publish system-1 (1 system, signal: true)');
});

test('the idle disconnect waits for busy storage and retries the final save once', async t => {
  let attempts = 0;
  const run = shutdown(
    t,
    {},
    {
      publishSystemWorkspace: async () => {
        run.events.push('publish');
        if (++attempts === 1) throw new PortableStorageBusyError('Storage is busy.');
        return { saved: '' };
      }
    }
  );
  await run.disconnectForInactivity('system-1', root);
  assert.deepEqual(run.events.slice(0, 5), [
    'POST /api/logoff',
    'GET /api/control',
    'publish',
    'GET /api/control',
    'publish'
  ]);
  assert.deepEqual(run.states, ['logged-off']);
});

test('a Read-Only idle disconnect records the timeout and publishes nothing', async t => {
  const run = shutdown(t, {}, { accessMode: 'read-only' });
  await run.disconnectForInactivity('system-1', root);
  assert.deepEqual(run.events, [
    'POST /api/logoff',
    'GET /api/control',
    'POST audit-batch',
    'POST /api/shutdown-ready'
  ]);
  assert.deepEqual(run.audits, ['READ-ONLY SESSION END: inactivity timeout after 15 minutes']);
});

test('a failed idle publication keeps the local workspace and still shuts down', async t => {
  const run = shutdown(
    t,
    {},
    {
      publishSystemWorkspace: async () => {
        throw new Error('The shared folder is unavailable.');
      }
    }
  );
  await run.disconnectForInactivity('system-1', root);
  const sent = run.events.filter(event => event !== 'POST audit-batch');
  assert.deepEqual(sent, [
    'POST /api/logoff',
    'GET /api/control',
    'POST /api/backup-failed',
    'POST /api/shutdown-ready'
  ]);
  assert.equal(sent.includes('POST lease-release'), false);
  assert.match(run.messages.at(-1) ?? '', /protected local workspace was retained/);
  assert.deepEqual(run.states, ['logged-off']);
  assert.equal(run.context.idleDisconnectPending?.current, false);
});

test('an idle disconnect already under way is not started again', async t => {
  const run = shutdown(t, {}, { idleDisconnectPending: { current: true } });
  await run.disconnectForInactivity('system-1', root);
  assert.deepEqual(run.events, []);
});

test('in a browser, a failed idle publication leaves the session blocked and recoverable', async t => {
  const run = shutdown(
    t,
    {},
    {
      publishSystemWorkspace: async () => {
        throw new Error('The shared folder is unavailable.');
      }
    },
    { portableHost: false }
  );
  await run.disconnectForInactivity('system-1', root);
  assert.deepEqual(run.states, ['blocked']);
  assert.match(run.messages.at(-1) ?? '', /Select Try to Reconnect/);
});

test('in a browser, an idle disconnect ends the session without closing the app', async t => {
  const run = shutdown(t, {}, {}, { portableHost: false });
  await run.disconnectForInactivity('system-1', root);
  assert.deepEqual(run.states, ['idle']);
  assert.equal(run.events.includes('POST /api/logoff'), false);
});

test('application shutdown publishes, audits, and releases the lease once, then reports ready', async t => {
  const run = shutdown(t);
  await run.prepareShutdown('window closed');
  await run.prepareShutdown('window closed');
  assert.equal(run.abort.signal.aborted, true);
  assert.deepEqual(run.events, [
    'POST /api/browser-closing',
    'publish system-1 (1 system, signal: true)',
    'POST audit-batch',
    'POST lease-release',
    'POST /api/shutdown-ready'
  ]);
  assert.match(run.audits[0], /^FULL ACCESS APPLICATION SHUTDOWN: .*reason window closed$/);
});

test('Read-Only application shutdown records the reason only', async t => {
  const run = shutdown(t, {}, { accessMode: 'read-only' });
  await run.prepareShutdown('window\nclosed');
  assert.deepEqual(run.audits, ['READ-ONLY SESSION END: window closed']);
  assert.equal(run.events.includes('POST lease-release'), false);
});

test('a failed shutdown publication marks the backup failed and still reports ready', async t => {
  const run = shutdown(
    t,
    {},
    {
      publishSystemWorkspace: async () => {
        throw new Error('The shared folder is unavailable.');
      }
    }
  );
  await run.prepareShutdown('window closed');
  assert.deepEqual(
    run.events.filter(event => event !== 'POST audit-batch'),
    ['POST /api/browser-closing', 'POST /api/backup-failed', 'POST /api/shutdown-ready']
  );
});
