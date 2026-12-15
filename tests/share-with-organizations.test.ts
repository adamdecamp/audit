import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SystemRecord, UserRecord } from '../app/domain/tracker-models.ts';
import type {
  OrganizationServices,
  OutlookDraftRequest
} from '../app/components/organization-services.ts';

// Share with Organizations, rendered in a jsdom page with stub storage and Outlook services: Email Each Organization
// opens one audited draft per organization with its own CSV or Status File, addressed to its ISSM and ISSO.

const { ShareWithOrganizationsModal } =
  await import('../app/components/ShareWithOrganizationsModal.tsx');
const { parseOrganizationStatusPackage } =
  await import('../app/application/organization-status-package.ts');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

const contact = (organization: string, position: string, email: string) => ({
  id: `${organization}-${position}`,
  organization,
  position,
  name: `${organization} ${position}`,
  methods: [{ type: 'Email' as const, value: email }]
});
const system: SystemRecord = {
  id: 'system-1',
  name: 'Atlas',
  type: 'GSS',
  organization: 'LM',
  archived: false,
  organizationContacts: [
    contact('GOV', 'ISSM', 'issm@gov.test'),
    contact('GOV', 'ISSO', 'isso@gov.test'),
    contact('GOV', 'System Administrator', 'admin@gov.test'),
    contact('LM', 'ISSM', 'issm@lm.test')
  ]
};
const user = (id: string, last: string, organization: string, disabled = false) =>
  ({
    id,
    systemId: 'system-1',
    organization,
    affiliatedOrganizations: [],
    last,
    first: 'Pat',
    middle: '',
    email: `${last.toLowerCase()}@example.test`,
    disabled,
    roles: ['General'],
    privilegedUsernames: [],
    privilegedTypes: [],
    artifacts: []
  }) as UserRecord;
const users = [
  user('1', 'Ames', 'GOV'),
  user('2', 'Birch', 'GOV', true),
  user('3', 'Cole', 'LM'),
  user('4', 'Drake', 'USMC')
];

function open(overrides: Partial<OrganizationServices> = {}, shared: SystemRecord = system) {
  const events: string[] = [],
    drafts: OutlookDraftRequest[] = [];
  const services: OrganizationServices = {
    audit: async action => (events.push(`audit ${action}`), true),
    warnAudit: () => undefined,
    report: async (context, error) => `${context} ${(error as Error).message}`,
    mapped: () => true,
    listOrganizations: async (_id, recorded) => recorded,
    createOrganization: async (_id, name) => name,
    draft: async (_id, request) => {
      events.push(`draft ${request.to}`);
      drafts.push(request);
      return 'op';
    },
    ...overrides
  };
  render(
    h(ShareWithOrganizationsModal, {
      system: shared,
      users,
      services,
      onPdf: () => undefined,
      onStatusFile: () => undefined
    })
  );
  return { events, drafts };
}

const message = () => document.querySelector('.renamer-message')?.textContent ?? '';
const emailButton = (section: number) =>
  [...document.querySelectorAll('.share-options section')][section].querySelector(
    'button.primary'
  ) as HTMLButtonElement;
async function until(done: () => boolean) {
  for (let tries = 0; tries < 400 && !done(); tries++)
    await act(() => new Promise(resolve => setTimeout(resolve, 5)));
  assert.ok(done(), 'timed out');
}

test('emailing the CSV opens one audited draft per organization with its ISSM and ISSO', async () => {
  const run = open();
  fireEvent.click(emailButton(1));
  await until(() => /opening for review/.test(message()));
  assert.deepEqual(run.events, [
    'audit PREPARE ORGANIZATION COMPLIANCE CSV EMAIL: organization GOV; recipients issm@gov.test, isso@gov.test; 1 active users; 1 not compliant; attachment ' +
      run.drafts[0].attachmentFilename,
    'draft issm@gov.test; isso@gov.test',
    'audit PREPARE ORGANIZATION COMPLIANCE CSV EMAIL: organization LM; recipients issm@lm.test; 1 active users; 1 not compliant; attachment ' +
      run.drafts[1].attachmentFilename,
    'draft issm@lm.test'
  ]);
  const [gov] = run.drafts;
  assert.match(gov.attachmentFilename ?? '', /^Atlas_GOV_Compliance_\d{8}\.csv$/);
  assert.match(gov.attachmentText ?? '', /"Ames"/);
  assert.doesNotMatch(gov.attachmentText ?? '', /"Birch"|"Cole"/, 'only its own active users');
  assert.deepEqual(gov.auditSystemIds, ['system-1']);
  assert.equal(
    message(),
    '2 Outlook drafts with the CSV attached are opening for review. Not emailed (no ISSM/ISSO email): USMC.'
  );
});

test('emailing the Status File attaches an integrity-protected file for each organization', async () => {
  const run = open();
  fireEvent.click(emailButton(2));
  await until(() => /opening for review/.test(message()));
  assert.equal(run.drafts.length, 2);
  const [gov] = run.drafts;
  assert.match(gov.attachmentFilename ?? '', /\.audit-status\.json$/);
  const opened = await parseOrganizationStatusPackage(gov.attachmentText ?? '');
  assert.deepEqual(
    opened.payload.users.map(item => [item.last, item.disabled]),
    [
      ['Ames', false],
      ['Birch', true]
    ],
    'its own users, disabled included'
  );
  assert.match(run.events[0], /^audit PREPARE ORGANIZATION STATUS FILE EMAIL: organization GOV;/);
});

test('a draft never opens when its audit record could not be written', async () => {
  const run = open({ audit: async () => false });
  fireEvent.click(emailButton(1));
  await until(() => /could not be written/.test(message()));
  assert.equal(run.drafts.length, 0);
  assert.match(
    message(),
    /The audit record for the GOV email could not be written, so its draft was not opened\./
  );
});

test('emailing needs the system folder mapped, so each export can be audited', async () => {
  const run = open({ mapped: () => false });
  fireEvent.click(emailButton(1));
  await until(() => !!message());
  assert.match(message(), /^Map this information system folder before emailing organizations/);
  assert.equal(run.events.length, 0);
});

test('every format offers Email Each Organization', () => {
  open();
  assert.equal(screen.getAllByRole('button', { name: 'Email Each Organization' }).length, 3);
});

test('an organization that turned off Direct User Email is emailed at its group email instead of its ISSM', async () => {
  const run = open(
    {},
    {
      ...system,
      organizationNoticePolicies: [{ organization: 'LM', groupEmails: ['LM-Accounts@lm.test'] }]
    }
  );
  assert.match(document.body.textContent ?? '', /group email \(lm-accounts@lm\.test\)/);
  fireEvent.click(emailButton(1));
  await until(() => /opening for review/.test(message()));
  assert.deepEqual(
    run.drafts.map(draft => draft.to),
    ['issm@gov.test; isso@gov.test', 'lm-accounts@lm.test']
  );
  assert.match(run.events[2], /organization LM; recipients lm-accounts@lm\.test;/);
});

test('a disabled Create Status File says why on the page, not only on hover', () => {
  open();
  const create = screen.getByRole('button', { name: 'Create Status File' }) as HTMLButtonElement,
    section = create.closest('section')?.textContent ?? '';
  if (create.disabled)
    assert.match(section, /Select an organization above|select just one to use it/);
  else assert.doesNotMatch(section, /select just one to use it/);
  for (const box of screen.getAllByRole('checkbox') as HTMLInputElement[])
    if (box.checked) fireEvent.click(box);
  assert.equal(create.disabled, true);
  assert.match(create.closest('section')?.textContent ?? '', /Select an organization above/);
});
