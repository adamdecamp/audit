import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { type SystemRecord } from '../app/domain/tracker-models.ts';
import { type AccessModeContext } from '../app/services/access-mode-session.ts';

// Saving the operator's name and switching between Read-Only and Full Access, run through the page's access-mode
// service with a stub page context and a fake portable launcher. The stub records what the page is told.

const launcherWindow = {
  __trackerSessionId: 'test-session',
  __trackerAccessMode: undefined as string | undefined,
  __portableHost: true,
  __windowsUser: 'DOMAIN\\jbrown',
  __operatorFullName: undefined as string | undefined,
  setInterval,
  clearInterval
};
(globalThis as { window?: unknown }).window = launcherWindow;
const { systemRoots } = await import('../app/services/storage-session.ts');
const { createAccessModeSession } = await import('../app/services/access-mode-session.ts');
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

type Page = {
  accessMode: unknown[];
  sessionState: unknown[];
  sessionMessage: string[];
  health: Record<string, unknown>[];
  operatorFullName: unknown[];
  readOnlyRecovery: unknown[];
  recoveries: unknown[][];
  published: string[];
  appliedManifests: unknown[];
  notifications: string[];
};

/** An access-mode service over a portable root, with a page and launcher the test can inspect. */
function accessModes(
  handlers: Record<string, LauncherHandler>,
  overrides: Partial<AccessModeContext> = {}
) {
  systemRoots().clear();
  systemRoots().set('system-1', { kind: 'portable', systemId: 'system-1', name: 'SYSTEM' });
  launcherWindow.__trackerAccessMode = overrides.accessMode ?? 'read-only';
  launcherWindow.__operatorFullName = undefined;
  const launcher = installFakeLauncher('system-1', { 'audit-batch': () => ({}), ...handlers }),
    page: Page = {
      accessMode: [],
      sessionState: [],
      sessionMessage: [],
      health: [],
      operatorFullName: [],
      readOnlyRecovery: [],
      recoveries: [],
      published: [],
      appliedManifests: [],
      notifications: []
    },
    context: Partial<AccessModeContext> = {
      accessMode: 'read-only',
      effectiveSelected: 'system-1',
      sessionId: 'test-session',
      sessionState: 'active',
      syncRunning: false,
      systems: [system],
      users: [],
      lastActivity: { current: 0 },
      setAccessMode: mode => void page.accessMode.push(mode),
      setSessionState: state => void page.sessionState.push(state),
      setSessionMessage: message => void page.sessionMessage.push(message as string),
      setOperatorFullName: name => void page.operatorFullName.push(name),
      setReadOnlyRecovery: value => void page.readOnlyRecovery.push(value),
      updateHealth: (_systemId, update) => void page.health.push(update),
      recordVerificationRecovery: () => undefined,
      applyVerifiedSystemManifest: async (_systemId, manifest) =>
        void page.appliedManifests.push(manifest),
      activateReadOnlyRecovery: async (...args) => void page.recoveries.push(args),
      offerLegacyWorkspaceRecovery: async () => false,
      publishSystemWorkspace: async (_root, systemId) => {
        page.published.push(systemId);
        return { saved: verification.saved, backup: verification.backup, unchanged: false };
      },
      ...overrides
    };
  return {
    page,
    launcher,
    service: createAccessModeSession(context as AccessModeContext)
  };
}

const sent = (requests: { method: string; action: string }[]) =>
  requests.map(request => `${request.method} ${request.action}`);

test('the operator name is registered with the launcher using its session headers', async t => {
  const { page, launcher, service } = accessModes({
    '/api/operator-profile': request => ({
      user: 'DOMAIN\\jbrown',
      fullName: (request.body as { fullName: string }).fullName,
      actor: 'Jacob Brown (DOMAIN\\jbrown)'
    })
  });
  t.after(launcher.restore);
  await service.saveOperatorIdentity('  Jacob   Brown ');
  const [profile] = launcher.requests;
  assert.equal(`${profile.method} ${profile.action}`, 'POST /api/operator-profile');
  assert.equal(profile.headers.get('Content-Type'), 'application/json');
  assert.equal(profile.headers.get('X-AUDIT-Lease-Session'), 'test-session');
  assert.deepEqual(profile.body, { fullName: 'Jacob Brown' });
  assert.deepEqual(page.operatorFullName, ['Jacob Brown']);
  assert.equal(launcherWindow.__operatorFullName, 'Jacob Brown');
});

test('an operator confirmation for another Windows account is refused', async t => {
  const { page, launcher, service } = accessModes({
    '/api/operator-profile': () => ({
      user: 'DOMAIN\\other',
      fullName: 'Jacob Brown',
      actor: 'Jacob Brown (DOMAIN\\other)'
    })
  });
  t.after(launcher.restore);
  await assert.rejects(service.saveOperatorIdentity('Jacob Brown'), /invalid operator identity/);
  assert.deepEqual(page.operatorFullName, []);
});

test('switching to Full Access upgrades the launcher, takes the lease, and verifies storage first', async t => {
  const manifest = { systems: [system], users: [], recognitionAliases: [] };
  const { page, launcher, service } = accessModes({
    '/api/session-upgrade': () => ({}),
    'lease-acquire': () => ({ acquired: true }),
    verify: () => ({ ...verification, manifest })
  });
  t.after(launcher.restore);
  await service.switchAccessMode();
  assert.deepEqual(sent(launcher.requests).slice(0, 3), [
    'POST /api/session-upgrade',
    'POST lease-acquire',
    'GET verify'
  ]);
  assert.equal(launcher.requests[2].query.get('audit'), 'startup');
  assert.deepEqual(page.appliedManifests, [manifest]);
  assert.equal(page.health[0]?.status, 'healthy');
  assert.equal(page.health[0]?.lastSaved, verification.saved);
  assert.deepEqual(page.accessMode, ['full']);
  assert.deepEqual(page.readOnlyRecovery, [null]);
  assert.deepEqual(page.sessionState, ['starting', 'active']);
  assert.equal(launcherWindow.__trackerAccessMode, 'full');
});

test('Full Access held by another operator keeps Read-Only active and healthy with no error report', async t => {
  const { page, launcher, service } = accessModes({
    '/api/session-upgrade': () => ({}),
    '/api/session-downgrade': () => ({}),
    'lease-acquire': () => ({
      acquired: false,
      holder: { actor: 'Ann Smith', computer: 'PC-2', startedAtUtc: '2026-11-30T22:20:06.000Z' }
    })
  });
  t.after(launcher.restore);
  const { subscribeToNotifications } = await import('../app/lib/notifications.ts');
  const stop = subscribeToNotifications(item => void page.notifications.push(JSON.stringify(item)));
  t.after(stop);
  await service.switchAccessMode();
  assert.deepEqual(sent(launcher.requests), [
    'POST /api/session-upgrade',
    'POST lease-acquire',
    'POST /api/session-downgrade'
  ]);
  assert.equal(launcherWindow.__trackerAccessMode, 'read-only');
  assert.deepEqual(page.accessMode, ['read-only']);
  assert.deepEqual(page.sessionState, ['starting', 'active']);
  assert.equal(page.sessionMessage.at(-1), '');
  assert.equal(page.health[0]?.status, 'healthy');
  assert.deepEqual(page.recoveries, []);
  assert.equal(page.notifications.length, 1);
  assert.match(
    page.notifications[0],
    /Full Access is currently held by Ann Smith on PC-2 \(session started [^)]+\)\. Read-Only Access remains active; choose Switch to Full Access again after they log off\./
  );
  assert.match(page.notifications[0], /"kind":"info","title":"Full Access Is in Use"/);
});

test('a failed Full Access verification releases the lease and enters Read-Only recovery', async t => {
  const { page, launcher, service } = accessModes({
    '/api/session-upgrade': () => ({}),
    'lease-acquire': () => ({ acquired: true }),
    'lease-release': () => ({}),
    verify: () => new Response('The audit chain is broken.', { status: 500 })
  });
  t.after(launcher.restore);
  await service.switchAccessMode();
  assert.ok(sent(launcher.requests).includes('POST lease-release'));
  assert.deepEqual(page.accessMode, []);
  assert.equal(page.recoveries.length, 1);
  assert.deepEqual(page.recoveries[0].slice(0, 2), ['system-1', 'Switch to Full Access failed.']);
});

test('switching to Read-Only publishes the workspace before downgrading the launcher', async t => {
  const { page, launcher, service } = accessModes(
    { '/api/session-downgrade': () => ({}) },
    { accessMode: 'full' }
  );
  t.after(launcher.restore);
  await service.switchAccessMode();
  assert.deepEqual(page.published, ['system-1']);
  assert.equal(sent(launcher.requests)[0], 'POST /api/session-downgrade');
  assert.equal(launcherWindow.__trackerAccessMode, 'read-only');
  assert.deepEqual(page.accessMode, ['read-only']);
  const audit = launcher.requests.find(request => request.action === 'audit-batch');
  assert.match(JSON.stringify(audit?.body), /Full Access changed to Read-Only Access/);
});

test('a failed publication keeps Full Access', async t => {
  const { page, launcher, service } = accessModes(
    { '/api/session-downgrade': () => ({}) },
    {
      accessMode: 'full',
      publishSystemWorkspace: async () => {
        throw new Error('The shared folder is unavailable.');
      }
    }
  );
  t.after(launcher.restore);
  await service.switchAccessMode();
  assert.equal(sent(launcher.requests).includes('POST /api/session-downgrade'), false);
  assert.deepEqual(page.accessMode, []);
  assert.deepEqual(page.sessionState, ['starting', 'active']);
  assert.equal(launcherWindow.__trackerAccessMode, 'full');
});
