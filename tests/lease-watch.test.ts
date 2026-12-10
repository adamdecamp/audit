import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { type LeaseWatchContext } from '../app/services/lease-watch.ts';

// The page's lease and idle watch, run with mocked timers, a stub document and page, and a fake portable launcher.
// Each minute it renews the Full Access lease unless protected work is running, and it disconnects an idle session.

const launcherWindow = {
  __trackerSessionId: undefined as string | undefined,
  __trackerAccessMode: undefined as string | undefined,
  __portableHost: true,
  __activeSystemId: 'system-1' as string | undefined,
  setInterval,
  clearInterval,
  setTimeout
};
(globalThis as { window?: unknown }).window = launcherWindow;
const listeners = new Map<string, { listener: () => void; options?: unknown }>();
(globalThis as { document?: unknown }).document = {
  addEventListener: (type: string, listener: () => void, options?: unknown) =>
    listeners.set(type, { listener, options }),
  removeEventListener: (type: string, listener: () => void) => {
    if (listeners.get(type)?.listener === listener) listeners.delete(type);
  }
};
const { systemRoots, leaseRenewMs } = await import('../app/services/storage-session.ts');
const { idleTimeoutMs } = await import('../app/lib/session-utils.ts');
const { watchLeaseAndIdle } = await import('../app/services/lease-watch.ts');
console.error = () => undefined;

const root = { kind: 'portable' as const, systemId: 'system-1', name: 'SYSTEM' };
const settle = async () => {
  for (let index = 0; index < 20; index++) await new Promise(resolve => setImmediate(resolve));
};

/** Starts the watch with mocked clocks and returns what the page and launcher saw. */
function watch(
  t: TestContext,
  handlers: Record<string, LauncherHandler> = {},
  overrides: Partial<LeaseWatchContext> = {}
) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  listeners.clear();
  systemRoots().clear();
  systemRoots().set('system-1', root);
  const launcher = installFakeLauncher('system-1', {
    'lease-renew': () => ({ renewed: true }),
    'error-report': () => ({}),
    ...handlers
  });
  t.after(launcher.restore);
  const abort = new AbortController(),
    page = {
      messages: [] as string[],
      states: [] as string[],
      disconnects: [] as string[],
      abort,
      lastActivity: { current: Date.now() },
      syncInProgress: { current: false },
      processingRunning: { current: false },
      leaseRenewPending: { current: false },
      publicationBySystem: { current: new Map() }
    },
    context: Partial<LeaseWatchContext> = {
      accessMode: 'full',
      sessionId: 'session-7',
      sessionState: 'active',
      lastActivity: page.lastActivity,
      syncInProgress: page.syncInProgress,
      processingRunning: page.processingRunning,
      leaseRenewPending: page.leaseRenewPending,
      publicationBySystem: page.publicationBySystem,
      idleDisconnectPending: { current: false },
      syncAbort: { current: abort },
      setSessionMessage: message => void page.messages.push(message as string),
      setSessionState: state => void page.states.push(state as string),
      disconnectForInactivity: async systemId => void page.disconnects.push(systemId),
      ...overrides
    },
    stop = watchLeaseAndIdle(context as LeaseWatchContext);
  t.after(stop);
  const renewals = () => launcher.requests.filter(request => request.action === 'lease-renew');
  return { ...page, stop, renewals, requests: launcher.requests };
}

test('the watch publishes the session identity for storage requests', t => {
  watch(t, {}, { sessionId: 'session-7', accessMode: 'read-only' });
  assert.equal(launcherWindow.__trackerSessionId, 'session-7');
  assert.equal(launcherWindow.__trackerAccessMode, 'read-only');
});

test('clicks, key presses, and mouse-wheel scrolling count as activity, and stopping removes them', t => {
  const run = watch(t);
  assert.deepEqual([...listeners.keys()], ['pointerdown', 'keydown', 'wheel']);
  assert.deepEqual(listeners.get('wheel')?.options, { passive: true });
  t.mock.timers.tick(5000);
  listeners.get('wheel')?.listener();
  assert.equal(run.lastActivity.current, Date.now());
  run.stop();
  assert.deepEqual([...listeners.keys()], []);
});

test('Full Access renews the lease each minute', async t => {
  const run = watch(t);
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  assert.equal(run.renewals().length, 2);
  assert.equal(run.renewals()[0].query.get('session'), 'session-7');
  assert.deepEqual(run.states, []);
});

test('Read-Only never renews the lease', async t => {
  const run = watch(t, {}, { accessMode: 'read-only' });
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  assert.equal(run.requests.length, 0);
});

test('the lease is not renewed while Sync or a publication is running', async t => {
  const run = watch(t);
  run.syncInProgress.current = true;
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  run.syncInProgress.current = false;
  run.publicationBySystem.current.set('system-1', {});
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  assert.equal(run.renewals().length, 0);
});

test('a renewal still pending is not sent again', async t => {
  const run = watch(t);
  run.leaseRenewPending.current = true;
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  assert.equal(run.renewals().length, 0);
});

test('a lease taken by another operator stops active work and blocks the session', async t => {
  const run = watch(t, {
    'lease-renew': () => ({ renewed: false }),
    'lease-acquire': () => ({
      acquired: false,
      holder: { actor: 'Ann Smith', computer: 'PC-2', startedAtUtc: '2026-11-30T22:20:06.000Z' }
    })
  });
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  assert.equal(run.abort.signal.aborted, true);
  assert.deepEqual(run.states, ['blocked']);
  assert.match(
    run.messages[0],
    /^Full Access is currently held by Ann Smith on PC-2 .* Reconnect to continue\.$/
  );
  assert.equal(run.leaseRenewPending.current, false);
});

test('a late lease answer does not block protected work that started meanwhile', async t => {
  const run = watch(t, {
    'lease-renew': () => {
      run.syncInProgress.current = true;
      return { renewed: false };
    },
    'lease-acquire': () => ({ acquired: false })
  });
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  assert.equal(run.abort.signal.aborted, false);
  assert.deepEqual(run.states, []);
});

test('a failed renewal request blocks the session', async t => {
  const failed = watch(t, {
    'lease-renew': () => new Response('The launcher is restarting.', { status: 500 })
  });
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  assert.equal(failed.abort.signal.aborted, true);
  assert.deepEqual(failed.states, ['blocked']);
  assert.equal(failed.leaseRenewPending.current, false);
});

test('a failed renewal request does not block protected work that started meanwhile', async t => {
  const late = watch(t, {
    'lease-renew': () => {
      late.publicationBySystem.current.set('system-1', {});
      return new Response('The launcher is restarting.', { status: 500 });
    }
  });
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  assert.equal(late.abort.signal.aborted, false);
  assert.deepEqual(late.states, []);
});

test('an idle session is disconnected once the timeout passes', async t => {
  const run = watch(t);
  for (let minute = 1; minute < idleTimeoutMs / leaseRenewMs; minute++) {
    t.mock.timers.tick(leaseRenewMs);
    await settle();
  }
  assert.deepEqual(run.disconnects, []);
  t.mock.timers.tick(leaseRenewMs);
  await settle();
  assert.deepEqual(run.disconnects, ['system-1']);
});

test('the idle clock does not run while processing or protected work is active', async t => {
  const run = watch(t);
  run.processingRunning.current = true;
  t.mock.timers.tick(idleTimeoutMs + leaseRenewMs);
  await settle();
  assert.deepEqual(run.disconnects, []);
  assert.equal(run.lastActivity.current, Date.now(), 'busy time counts as activity');
});

test('the watch does nothing while the session is not active', async t => {
  const run = watch(t, {}, { sessionState: 'blocked' });
  t.mock.timers.tick(idleTimeoutMs + leaseRenewMs);
  await settle();
  assert.equal(run.requests.length, 0);
  assert.deepEqual(run.disconnects, []);
});
