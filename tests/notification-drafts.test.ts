import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher } from './fake-launcher.ts';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { type NotificationDraftContext } from '../app/services/notification-drafts.ts';

// Preparing an individual Outlook draft from a User Record, run through the page's notification-draft service with a
// stub page context and a fake launcher: what the launcher is asked to draft, and what the User Record keeps.

(globalThis as { window?: unknown }).window = {
  __trackerSessionId: 'test-session',
  setInterval,
  clearInterval
};
const { systemRoots } = await import('../app/services/storage-session.ts');
const { createNotificationDrafts } = await import('../app/services/notification-drafts.ts');

const system: SystemRecord = {
  id: 'system-1',
  name: 'Alpha',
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
const issues = [
  { state: 'Missing' as const, requirement: 'User Agreement' },
  { state: 'Overdue' as const, requirement: 'DoD Cyber Cert' }
];

type Draft = {
  to: string;
  subject: string;
  body: string;
  templateTypes: string[];
  auditSystemIds: string[];
};

/** Prepares one draft for `user` and returns what the launcher was asked for and what the page kept. */
async function prepare(user: UserRecord, systems: SystemRecord[] = [system]) {
  systemRoots().clear();
  systemRoots().set('system-1', { kind: 'portable', systemId: 'system-1', name: 'SYSTEM' });
  const audits: string[] = [],
    launcher = installFakeLauncher('system-1', {
      'audit-batch': request => void audits.push(...(request.body as string[])),
      'outlook-draft': () => ({ operationId: 'op-1' }),
      'lease-renew': () => ({ renewed: true }),
      report: request => ({
        filename: request.query.get('filename'),
        saved: new Date().toISOString(),
        sha256: 'a'.repeat(64)
      })
    }),
    page = { users: [user], saved: [] as UserRecord[][], active: null as UserRecord | null };
  try {
    const result = await createNotificationDrafts({
      activeUser: user,
      setActiveUser: value => void (page.active = value as UserRecord),
      setUsers: value => void (page.users = value as UserRecord[]),
      systems,
      users: [user],
      writeSystemManifest: async (_root, _systemId, _systems, users) => {
        page.saved.push(users ?? []);
        return { saved: '', backup: '', unchanged: false };
      }
    } as NotificationDraftContext).prepareIndividualNotificationDraft(user, issues);
    const draft = launcher.requests.find(request => request.action === 'outlook-draft')
      ?.body as Draft;
    return { result, draft, audits, page, requests: launcher.requests };
  } finally {
    launcher.restore();
  }
}

test('each draft counts the contact attempts recorded in the User Record', async () => {
  const first = await prepare(jacob);
  assert.equal(
    first.draft.subject,
    'Action Required — Alpha — Account Documents — Contact Attempt 1'
  );
  assert.equal(first.result.user.changes?.length, 1);
  assert.equal(first.result.user.changes![0].action, 'Paperwork Notification Draft Prepared');
  assert.deepEqual(
    first.page.saved.at(-1),
    first.page.users,
    'the history is saved before drafting'
  );
  assert.equal(first.page.active, first.result.user);

  const second = await prepare(first.result.user);
  assert.equal(
    second.draft.subject,
    'Action Required — Alpha — Account Documents — Contact Attempt 2'
  );
  assert.match(first.draft.body, /Contact Attempt 1: This is our first documented outreach/);
  assert.match(
    second.draft.body,
    /Contact Attempt 2: Our records show that 1 previous Outlook draft was prepared/
  );
  assert.equal(second.result.user.changes?.length, 2);
  assert.match(
    second.audits.join('\n'),
    /contact attempt 2; requirements User Agreement \(Missing\), DoD Cyber Cert \(Overdue\)/
  );
});

test('the launcher attaches the templates the requirements need and audits the user’s system', async () => {
  const { draft, result } = await prepare(jacob);
  assert.equal(draft.to, 'jacob.brown@example.com');
  assert.deepEqual(draft.templateTypes, ['user-agreement']);
  assert.deepEqual(draft.auditSystemIds, ['system-1']);
  assert.match(
    result.message,
    /^Outlook draft queued with 1 applicable template attached · Operation op-1\./
  );
});

test('a user whose organization is not emailed directly gets an Organization Notice at the group email', async () => {
  const locked: SystemRecord = {
      ...system,
      organizationNoticePolicies: [{ organization: 'LM', groupEmails: ['lm-accounts@example.com'] }]
    },
    { draft, result, audits, requests } = await prepare(jacob, [locked]);
  assert.equal(draft.to, 'lm-accounts@example.com');
  assert.equal(draft.subject, 'Action Required — Alpha — Account Documents — LM');
  assert.deepEqual(draft.templateTypes, ['user-agreement']);
  const stored = requests.find(request => request.action === 'report')!.query.get('filename');
  assert.match(stored ?? '', /^Organization-Notice_LM_\d{8}_[0-9A-F]{8}\.pdf$/);
  assert.equal((draft as Draft & { reportFilename: string }).reportFilename, stored);
  assert.match(audits.join('\n'), /PREPARE ORGANIZATION NOTICE: organization LM/);
  assert.doesNotMatch(audits.join('\n'), /PREPARE INDIVIDUAL OUTLOOK DRAFT/);
  assert.match(
    result.user.changes![0].description,
    /via organization group email lm-accounts@example\.com/
  );
  assert.match(result.message, /^Organization notice for LM queued to lm-accounts@example\.com/);
});
