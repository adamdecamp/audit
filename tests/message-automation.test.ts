import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { installFakeLauncher, type FakeLauncher, type LauncherHandler } from './fake-launcher.ts';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';
import { subscribeToNotifications, type AppNotification } from '../app/lib/notifications.ts';
import type { SystemRecord, UserRecord } from '../app/domain/tracker-models.ts';
import type { RequirementPolicy } from '../app/domain/requirement-policy.ts';

// The Notices window (Compliance Follow-Up), rendered in a jsdom page: who each filter finds, what the summary counts,
// and what preparing an Outlook draft batch records and asks the portable launcher for.

const { MessageAutomation } = await import('../app/components/MessageAutomation.tsx');
const { systemRoots } = await import('../app/services/storage-session.ts');
const { registerSystemRequirementPolicies } = await import('../app/domain/user-requirements.ts');
const { defaultRequirementPolicy } = await import('../app/domain/requirement-policy.ts');
const { calendarDateLabel } = await import('../app/lib/compliance-time-zone.ts');
type Props = ComponentProps<typeof MessageAutomation>;

const page = window as unknown as { __trackerSessionId?: string; __activeSystemId?: string };
page.__trackerSessionId = 'test-session';
page.__activeSystemId = 'system-1';

let launcher: FakeLauncher | undefined;
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  launcher?.restore();
  launcher = undefined;
  systemRoots().clear();
  registerSystemRequirementPolicies([]);
});

const atlas: SystemRecord = {
  id: 'system-1',
  name: 'Atlas',
  type: 'GSS',
  organization: 'LM',
  archived: false
};
const borealis: SystemRecord = { ...atlas, id: 'system-2', name: 'Borealis' };

function person(id: string, last: string, email: string, more: Partial<UserRecord> = {}) {
  return {
    id,
    systemId: 'system-1',
    organization: 'LM',
    affiliatedOrganizations: [],
    last,
    first: 'Pat',
    middle: '',
    email,
    disabled: false,
    roles: ['General'],
    privilegedUsernames: [],
    privilegedTypes: [],
    artifacts: [],
    ...more
  } as UserRecord;
}

/** A filename date `days` before today, such as 24AUG2026. */
function daysAgo(days: number) {
  const date = new Date(Date.now() - days * 86_400_000);
  return `${String(date.getUTCDate()).padStart(2, '0')}${date.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toUpperCase()}${date.getUTCFullYear()}`;
}

const portable = (systemId = 'system-1') =>
  systemRoots().set(systemId, { kind: 'portable', systemId, name: 'SYSTEM' });

type Recorded = {
  userIds: string[];
  state: string;
  kind: string;
  batch: number;
  of: number;
  issues?: Record<string, string[]>;
};

function open(props: Partial<Props> = {}) {
  const recorded: Recorded[] = [],
    notes: AppNotification[] = [];
  const stop = subscribeToNotifications(note => void notes.push(note));
  afterEach(stop);
  const systems = props.systems ?? [atlas];
  registerSystemRequirementPolicies(systems);
  render(
    h(MessageAutomation, {
      systems,
      users: [],
      initialState: 'Missing',
      initialSystem: 'all',
      onRecordNotices: async (userIds, state, kind, batch, of, issuesById) =>
        void recorded.push({
          userIds,
          state,
          kind,
          batch,
          of,
          ...(issuesById
            ? {
                issues: Object.fromEntries(
                  [...issuesById].map(([id, list]) => [id, list.map(item => item.requirement)])
                )
              }
            : {})
        }),
      onOrganizationNotice: async () => 'notice queued',
      onIndividualDraft: async () => 'draft queued',
      ...props
    })
  );
  return { recorded, notes };
}

/** Answers the launcher requests a draft makes; `draft` answers the Outlook draft itself. */
function launch(draft: LauncherHandler = () => ({ operationId: 'op-7' })) {
  launcher = installFakeLauncher('*', {
    'audit-batch': () => ({}),
    'outlook-sender': () => ({ address: 'helpdesk@example.test' }),
    'outlook-draft': draft
  });
  return launcher;
}

const select = (label: string) => screen.getByLabelText(label) as unknown as HTMLSelectElement;
/** The options' names; an Artifact Type option also ends with how many users it would reach, which is left off. */
const options = (label: string) =>
  [...select(label).options].map(option => option.text.replace(/ · \d+$/, ''));
const hints = () =>
  [...document.querySelectorAll('.hint')].map(hint => hint.textContent).join('\n');
const summary = () => document.querySelector('.message-summary')?.textContent ?? '';
const rows = () =>
  [...(document.querySelector('.message-list')?.querySelectorAll('article') ?? [])].map(
    row => row.textContent
  );
const button = (name: string | RegExp) =>
  screen.getByRole('button', { name }) as unknown as HTMLButtonElement;
const until = async (ready: () => boolean) => {
  for (let tries = 0; tries < 200 && !ready(); tries++)
    await act(async () => await new Promise(resolve => setTimeout(resolve, 5)));
  assert.ok(ready(), 'timed out');
};

test('the summary counts each address once, and users no draft can reach', () => {
  open({
    users: [
      person('1', 'Brown', 'Pat.Kim@example.test'),
      person('2', 'Gray', 'pat.kim@example.test '),
      person('3', 'Hale', ''),
      person('4', 'Ives', 'not-an-address'),
      person('5', 'Jones', 'jones@example.test', { disabled: true, organization: 'USMC' })
    ]
  });
  assert.deepEqual(options('Organization'), ['All Organizations', 'LM'], 'disabled users add none');
  assert.equal(
    summary(),
    '1 Recipient · 1 Batch4 actionable records · 2 without a valid Official Email, not in any draft'
  );
  assert.deepEqual(rows(), [
    'Brown, PatPat.Kim@example.test · LMSAAR',
    'Gray, Patpat.kim@example.test  · LMSAAR',
    'Hale, PatNo Official Email · LMSAARNot in a Draft',
    'Ives, Patnot-an-address · LMSAARNot in a Draft'
  ]);
  assert.equal(button(/Open Batch/).textContent, 'Open Batch 1 of 1 (1)');
});

test('a user with an active exception is listed but not notified', () => {
  open({
    users: [
      person('1', 'Brown', 'brown@example.test', {
        exceptions: [
          {
            id: 'exception-1',
            artifact: 'SAAR',
            reason: 'Pending form',
            approvedBy: 'ISSM',
            createdAt: '2026-01-01T00:00:00.000Z',
            createdBy: 'operator',
            expiresOn: '2099-03-15'
          }
        ]
      }),
      person('2', 'Gray', 'gray@example.test')
    ]
  });
  assert.equal(summary(), '1 Recipient · 1 Batch1 actionable record · 1 active exception excluded');
  assert.deepEqual(rows(), [
    'Gray, Patgray@example.test · LMSAAR',
    `Brown, Patbrown@example.test · LM · Exception through ${calendarDateLabel('2099-03-15')}Not Notified`
  ]);
});

test('with no one to notify the window says so and offers no batch', () => {
  open({ users: [person('1', 'Brown', 'brown@example.test', { disabled: true })] });
  assert.equal(summary(), '0 Recipients · 0 Batches0 actionable records');
  assert.equal(screen.queryAllByRole('button', { name: /Open Batch/ }).length, 0);
  assert.match(
    document.querySelector('.message-list .empty')?.textContent ?? '',
    /No users have missing SAAR under these filters\./
  );
});

test('the filters narrow by system and organization, and recipients are batched per system', () => {
  open({
    systems: [atlas, borealis, { ...atlas, id: 'system-3', name: 'Retired', archived: true }],
    users: [
      person('1', 'Brown', 'brown@example.test'),
      person('2', 'Gray', 'gray@example.test', { systemId: 'system-2', organization: 'AF' }),
      person('3', 'Hale', 'hale@example.test', { systemId: 'system-3', organization: 'NAVY' }),
      person('4', 'Ives', 'ives@example.test', { systemId: 'system-2', organization: 'LM' })
    ]
  });
  assert.deepEqual(options('Information System'), ['All Active Systems', 'Atlas', 'Borealis']);
  assert.deepEqual(options('Organization'), ['All Organizations', 'AF', 'LM']);
  assert.match(summary(), /^3 Recipients · 2 Batches/);
  assert.deepEqual(
    screen.getAllByRole('button', { name: /Open Batch/ }).map(item => item.textContent),
    ['Open Batch 1 of 2 (1)', 'Open Batch 2 of 2 (2)']
  );

  fireEvent.change(select('Organization'), { target: { value: 'LM' } });
  assert.deepEqual(rows(), [
    'Brown, Patbrown@example.test · LMSAAR',
    'Ives, Patives@example.test · LMSAAR'
  ]);
  fireEvent.change(select('Information System'), { target: { value: 'system-2' } });
  assert.equal(select('Organization').value, 'all', 'a new system clears the organization');
  assert.deepEqual(rows(), [
    'Gray, Patgray@example.test · AFSAAR',
    'Ives, Patives@example.test · LMSAAR'
  ]);
  fireEvent.change(select('Organization'), { target: { value: 'AF' } });
  fireEvent.change(select('Information System'), { target: { value: 'system-1' } });
  assert.deepEqual(options('Organization'), ['All Organizations', 'LM']);
  assert.deepEqual(rows(), ['Brown, Patbrown@example.test · LMSAAR']);
});

test('types and their display names follow the systems in scope', () => {
  const badge: RequirementPolicy = {
    ...structuredClone(defaultRequirementPolicy),
    customTypes: [{ name: 'Badge Training', code: 'Badge_Training' }],
    typeLabels: [{ kind: 'SAAR', label: 'Access Request (DD 2875)' }]
  };
  open({
    systems: [atlas, { ...borealis, requirementPolicy: badge }],
    users: [person('1', 'Brown', 'brown@example.test')]
  });
  assert.ok(options('Artifact Type').includes('Badge Training'), 'all systems know it');
  assert.equal(options('Artifact Type')[0], 'SAAR', 'systems that differ show the stored name');
  fireEvent.change(select('Artifact Type'), { target: { value: 'Badge Training' } });
  fireEvent.change(select('Information System'), { target: { value: 'system-2' } });
  assert.equal(options('Artifact Type')[0], 'Access Request (DD 2875)');
  assert.equal(select('Artifact Type').value, 'Badge Training');
  fireEvent.change(select('Information System'), { target: { value: 'system-1' } });
  assert.ok(!options('Artifact Type').includes('Badge Training'), 'Atlas has no such type');
  assert.equal(select('Artifact Type').value, 'SAAR', 'the selection falls back to a known type');
  assert.deepEqual(rows(), ['Brown, Patbrown@example.test · LMSAAR'], 'and so does the list');
});

test('opens on the type with the most users to contact, and counts each type', () => {
  open({
    users: [
      person('1', 'Brown', 'brown@example.test', {
        artifacts: [{ kind: 'SAAR', filename: `Brown_Pat_(LM)_GEN_SAAR_${daysAgo(30)}.pdf.zip` }]
      } as Partial<UserRecord>),
      person('2', 'Green', 'green@example.test', {
        artifacts: [{ kind: 'SAAR', filename: `Green_Pat_(LM)_GEN_SAAR_${daysAgo(30)}.pdf.zip` }]
      } as Partial<UserRecord>)
    ]
  });
  // Nobody is missing a SAAR, so the window does not open on an empty SAAR list.
  assert.notEqual(select('Artifact Type').value, 'SAAR');
  assert.match(summary(), /^2 Recipients/);
  const shown = [...select('Artifact Type').options].map(option => option.text);
  assert.ok(shown.includes('SAAR · 0'), shown.join(', '));
  assert.ok(
    shown.some(text => /^DoD Cyber Cert · 2$/.test(text)),
    shown.join(', ')
  );
});

test('changing the status keeps the type when it still applies there', () => {
  open({ initialState: 'Overdue' });
  fireEvent.change(select('Artifact Type'), { target: { value: 'DoD Cyber Cert' } });
  fireEvent.change(select('Compliance Status'), { target: { value: 'Missing' } });
  assert.equal(select('Artifact Type').value, 'DoD Cyber Cert');
  assert.equal(
    screen.getAllByRole('heading', { level: 3 })[0].textContent,
    'Missing DoD Cyber Cert'
  );
});

test('a system that revalidates its SAARs can send notices for overdue ones', () => {
  const revalidated: RequirementPolicy = {
    ...structuredClone(defaultRequirementPolicy),
    requirements: defaultRequirementPolicy.requirements.map(requirement =>
      requirement.kind === 'SAAR' ? { ...requirement, renewalMonths: 12 } : requirement
    )
  };
  open({
    systems: [atlas, { ...borealis, requirementPolicy: revalidated }],
    initialState: 'Overdue',
    users: [
      person('1', 'Brown', 'brown@example.test', {
        systemId: 'system-2',
        artifacts: [{ kind: 'SAAR', filename: `Brown_Pat_(LM)_GEN_SAAR_${daysAgo(400)}.pdf` }]
      })
    ]
  });
  fireEvent.change(select('Information System'), { target: { value: 'system-1' } });
  assert.ok(!options('Artifact Type').includes('SAAR'), 'Atlas never lets a SAAR expire');
  fireEvent.change(select('Information System'), { target: { value: 'system-2' } });
  fireEvent.change(select('Artifact Type'), { target: { value: 'SAAR' } });
  assert.equal(select('Artifact Type').value, 'SAAR');
  assert.deepEqual(rows(), ['Brown, Patbrown@example.test · LMSAAR']);
});

test('a draft batch is audited and recorded, then the launcher opens it in Outlook', async () => {
  portable();
  const run = launch();
  const { recorded } = open({
    systems: [
      {
        ...atlas,
        requirementPolicy: {
          ...structuredClone(defaultRequirementPolicy),
          dueSoonDays: 45,
          typeLabels: [{ kind: 'DoD Cyber Cert', label: 'Cyber Awareness' }]
        }
      }
    ],
    initialState: 'Due Within 30 Days',
    users: [
      person('1', 'Brown', 'Brown@example.test', {
        artifacts: [
          { kind: 'DoD Cyber Cert', filename: `Brown_Pat_(LM)_DoD_Cyber_Cert_${daysAgo(340)}.pdf` }
        ]
      })
    ]
  });
  fireEvent.change(select('Artifact Type'), { target: { value: 'DoD Cyber Cert' } });
  assert.deepEqual(rows(), ['Brown, PatBrown@example.test · LMCyber Awareness']);
  assert.equal(options('Compliance Status')[1], 'Due Within 45 Days');
  await until(() => !!screen.queryByText(/helpdesk@example\.test/));

  fireEvent.click(button('Open Batch 1 of 1 (1)'));
  assert.equal(button('Preparing…').disabled, true);
  assert.match(
    document.querySelector('.renamer-message')?.textContent ?? '',
    /A slow network share may take several minutes/
  );
  await until(() => /Outlook draft queued/.test(document.body.textContent ?? ''));

  const [audit] = run.requests.filter(request => request.action === 'audit-batch');
  assert.match(
    JSON.stringify(audit.body),
    /PREPARE OUTLOOK DRAFT BATCH 1 OF 1: system Atlas; 1 BCC recipients; 1 due within 45 days DoD Cyber Cert records; organization all/
  );
  assert.deepEqual(recorded, [
    { userIds: ['1'], state: 'Due Within 30 Days', kind: 'DoD Cyber Cert', batch: 1, of: 1 }
  ]);
  const draft = run.requests.find(request => request.action === 'outlook-draft')!;
  const sent = draft.body as Record<string, unknown>;
  assert.equal(sent.bcc, 'brown@example.test');
  assert.equal(sent.subject, 'Action Required — Atlas — Cyber Awareness — Due Within 45 Days');
  assert.match(String(sent.body), /your Cyber Awareness is due within 45 days\./);
  assert.deepEqual(sent.templateTypes, [], 'no attachment');
  assert.deepEqual(sent.auditSystemIds, ['system-1']);
  assert.ok(
    run.requests.indexOf(audit) < run.requests.indexOf(draft),
    'the audit entry is written before the draft is requested'
  );
  assert.equal(
    document.querySelector('.renamer-message')?.textContent,
    'Outlook draft queued for Atlas · Operation op-7. It may take a moment for Outlook to display it.'
  );
  assert.equal(button('Preparing…').disabled, true, 'a second draft waits while Outlook opens it');
});

test('User Agreement and 8140 memo notices attach their Template-folder document', async () => {
  portable();
  const run = launch();
  open({ users: [person('1', 'Brown', 'brown@example.test', { roles: ['Privileged'] })] });
  fireEvent.change(select('Artifact Type'), { target: { value: 'User Agreement' } });
  assert.match(
    hints(),
    /Each system receives its own draft with Template\/Last_First_\(ORG\)_User_Agreement_DDMMMYYYY\.pdf attached\./
  );
  fireEvent.click(button(/Open Batch/));
  await until(() => /Outlook draft queued/.test(document.body.textContent ?? ''));
  assert.match(
    document.querySelector('.renamer-message')?.textContent ?? '',
    /with Last_First_\(ORG\)_User_Agreement_DDMMMYYYY\.pdf attached/
  );
  const draft = run.requests.find(request => request.action === 'outlook-draft')!;
  assert.deepEqual((draft.body as { templateTypes: string[] }).templateTypes, ['user-agreement']);
  assert.match(
    JSON.stringify(run.requests.find(request => request.action === 'audit-batch')!.body),
    /attached Last_First_\(ORG\)_User_Agreement/
  );

  cleanup();
  open({ users: [person('1', 'Brown', 'brown@example.test', { roles: ['Privileged'] })] });
  fireEvent.change(select('Artifact Type'), { target: { value: '8140 Cert Memo' } });
  assert.match(
    hints(),
    /Template\/Last_First_\(Org\)_8140_Qualification_Memo_DDMMMYYYY\.pdf attached/
  );
});

test('a Template-folder document needs the portable launcher', async () => {
  systemRoots().set('system-1', asDirectoryHandle(new MemoryDirectory('SYSTEM')));
  const { recorded, notes } = open({
    users: [person('1', 'Brown', 'brown@example.test')]
  });
  fireEvent.change(select('Artifact Type'), { target: { value: 'User Agreement' } });
  fireEvent.click(button(/Open Batch/));
  await until(() => notes.some(note => note.title === 'Outlook Draft Failed'));
  assert.match(
    notes.find(note => note.title === 'Outlook Draft Failed')!.message,
    /portable Windows launcher is required to attach the requested Template-folder document/
  );
  assert.equal(recorded.length, 0);
  assert.equal(
    document.querySelector('.renamer-message')?.textContent,
    'The Outlook draft could not be prepared.'
  );
  assert.equal(button(/Open Batch/).disabled, false, 'the batch can be tried again');
});

test('a draft for a system whose folder is not mapped is refused before anything is recorded', () => {
  const { recorded, notes } = open({ users: [person('1', 'Brown', 'brown@example.test')] });
  fireEvent.click(button(/Open Batch/));
  assert.deepEqual(
    notes.map(note => [note.title, note.message]),
    [
      [
        'Mapped Folder Required',
        'Map every affected system before opening this draft so its audit record can be written: Atlas.'
      ]
    ]
  );
  assert.equal(recorded.length, 0);
  assert.equal(button(/Open Batch/).disabled, false);
});

const lockedAtlas: SystemRecord = {
  ...atlas,
  organizationNoticePolicies: [{ organization: 'GOV', groupEmails: ['gov-accounts@example.test'] }]
};
const view = (name: string) => fireEvent.click(button(name));

test('a group-emailed organization is left out of the BCC batches and gets one notice instead', async () => {
  const notices: { systemId: string; organization: string; users: string[] }[] = [];
  open({
    systems: [lockedAtlas],
    initialSystem: 'system-1',
    users: [
      person('1', 'Brown', 'brown@example.test'),
      person('2', 'Gray', 'gray@example.test', { organization: 'GOV' })
    ],
    onOrganizationNotice: async (systemId, organization, entries) => {
      notices.push({ systemId, organization, users: entries.map(entry => entry.user.id) });
      return 'GOV notice queued';
    }
  });
  assert.equal(
    summary(),
    '1 Recipient · 1 Batch2 actionable records · 1 in organization notices (Contact Organizations)'
  );
  assert.deepEqual(rows(), [
    'Brown, Patbrown@example.test · LMSAAR',
    'Gray, Patgray@example.test · GOVSAAROrganization Notice'
  ]);
  view('Contact Organizations');
  fireEvent.click(button('Prepare GOV Notice (1)'));
  await until(() => /GOV notice queued/.test(document.body.textContent ?? ''));
  assert.deepEqual(notices, [{ systemId: 'system-1', organization: 'GOV', users: ['2'] }]);
  assert.deepEqual(
    screen.getAllByRole('button', { name: /Batch \d/ }).map(item => item.textContent),
    ['Open LM Batch 1 of 1 (1)'],
    'the directly emailed organization gets its own batch'
  );
});

test('Batch by Organization gives each organization its own numbered batches', () => {
  open({
    users: [
      person('1', 'Brown', 'brown@example.test'),
      person('2', 'Gray', 'gray@example.test', { organization: 'AF' }),
      person('3', 'Hale', 'hale@example.test', { organization: 'AF' })
    ]
  });
  assert.deepEqual(
    screen.getAllByRole('button', { name: /Open Batch/ }).map(item => item.textContent),
    ['Open Batch 1 of 1 (3)']
  );
  fireEvent.click(screen.getByLabelText('Batch by Organization'));
  assert.deepEqual(
    screen.getAllByRole('button', { name: /Batch 1/ }).map(item => item.textContent),
    ['Open AF Batch 1 of 1 (2)', 'Open LM Batch 1 of 1 (1)']
  );
});

test('an all-documents batch lists the documents found and records each user’s own', async () => {
  portable();
  const run = launch();
  const { recorded } = open({
    users: [
      person('1', 'Brown', 'brown@example.test', {
        artifacts: [{ kind: 'SAAR', filename: `Brown_Pat_(LM)_GEN_SAAR_${daysAgo(10)}.pdf` }]
      } as Partial<UserRecord>),
      person('2', 'Gray', 'gray@example.test')
    ]
  });
  view('Contact Organizations');
  fireEvent.click(screen.getByLabelText('Include All Overdue and Missing Documents'));
  fireEvent.click(button('Open LM Batch 1 of 1 (2)'));
  await until(() => /Outlook draft queued/.test(document.body.textContent ?? ''));
  const sent = run.requests.find(request => request.action === 'outlook-draft')!.body as Record<
    string,
    unknown
  >;
  assert.equal(sent.subject, 'Action Required — Atlas — Account Documents — Overdue or Missing');
  assert.match(String(sent.body), /please check your own account documents against this list/);
  const [entry] = recorded;
  assert.deepEqual(entry.userIds, ['1', '2']);
  assert.ok(!entry.issues!['1'].includes('SAAR'), 'Brown has a SAAR on file');
  assert.ok(entry.issues!['2'].includes('SAAR'));
});

test('each user can be emailed all of their outstanding requirements, one draft at a time', async () => {
  const drafted: string[][] = [];
  open({
    users: [person('1', 'Brown', 'brown@example.test')],
    onIndividualDraft: async (user, issues) => {
      drafted.push([user.id, ...issues.map(issue => issue.requirement)]);
      return 'Brown drafted';
    }
  });
  fireEvent.click(button(/^Prepare Next Draft: Brown, Pat/));
  await until(() => /Brown drafted/.test(document.body.textContent ?? ''));
  assert.equal(drafted[0][0], '1');
  assert.ok(drafted[0].includes('SAAR'));
  assert.equal(button('All Drafts Prepared').disabled, true);
});

test('Contact All Users ignores the type filters and offers the all-users email', () => {
  open({ users: [person('1', 'Brown', 'brown@example.test')], initialSystem: 'system-1' });
  view('Contact All Users');
  assert.equal(select('Artifact Type').disabled, true);
  assert.equal(select('Organization').disabled, true);
  assert.ok(screen.getByRole('heading', { name: 'Email All Active Users' }));
  assert.equal(document.querySelector('.message-list'), null);
});
