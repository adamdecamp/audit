import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { cleanup, render } from '@testing-library/react';
import type { SystemRecord, UserRecord } from '../app/domain/tracker-models.ts';

// The User Directory table rendered in a jsdom page: what each requirement cell says for active and disabled users.

const { UserDirectoryTable } = await import('../app/components/UserDirectoryTable.tsx');
const { directoryColumns } = await import('../app/hooks/useDirectoryState.ts');
const { registerSystemRequirementPolicies } = await import('../app/domain/user-requirements.ts');

afterEach(() => {
  cleanup();
  registerSystemRequirementPolicies([]);
});

const system: SystemRecord = {
  id: 's1',
  name: 'Atlas',
  type: 'GSS',
  organization: 'GOV',
  archived: false
};
const asOf = new Date('2026-11-22T18:00:00.000Z');
const user = (id: string, last: string, extra: Partial<UserRecord> = {}): UserRecord => ({
  id,
  systemId: 's1',
  organization: 'GOV',
  affiliatedOrganizations: [],
  last,
  first: 'Test',
  middle: '',
  email: `${id}@example.test`,
  disabled: false,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: [{ kind: 'SAAR', filename: `${last}_Test_(GOV)_GEN_SAAR_01OCT2026.pdf` }],
  exceptions: [
    {
      id: `${id}-exception`,
      artifact: 'User Agreement',
      reason: 'Signature pending',
      approvedBy: 'Approver',
      createdAt: '2026-11-01T00:00:00.000Z',
      createdBy: 'Operator',
      expiresOn: '2026-12-31'
    }
  ],
  ...extra
});

/** Each row's requirement cells, by column label. */
function cells(users: UserRecord[]) {
  registerSystemRequirementPolicies([system]);
  render(
    h(UserDirectoryTable, {
      users,
      shownColumns: directoryColumns,
      showPrivilegedType: false,
      directoryAsOfMinute: Math.floor(asOf.getTime() / 60_000),
      onOpenUser: () => undefined
    })
  );
  const labels = [...document.querySelectorAll('thead th')].map(cell => cell.textContent ?? ''),
    first = labels.indexOf('SAAR');
  return [...document.querySelectorAll('tbody tr')].map(row => {
    const values = [...row.querySelectorAll('td')].map(cell => ({
      text: cell.textContent ?? '',
      className: cell.querySelector('.status')?.className ?? ''
    }));
    return Object.fromEntries(labels.slice(first).map((label, at) => [label, values[first + at]]));
  });
}

test('a disabled user keeps showing each requirement’s status, without exceptions', () => {
  const [active, disabled] = cells([user('a', 'Active'), user('d', 'Gone', { disabled: true })]);
  assert.equal(active['SAAR'].text, 'On File');
  assert.equal(
    disabled['SAAR'].text,
    'On File',
    'the status stays visible for a reactivation review'
  );
  assert.equal(disabled['User Agreement'].text, 'Missing');
  assert.match(active['User Agreement'].text, /^MissingException through /);
  assert.doesNotMatch(disabled['User Agreement'].text, /Exception/);
});

test('a requirement that does not apply to the user says N/A', () => {
  const [general, dta] = cells([
    user('a', 'Active'),
    user('t', 'Tech', { roles: ['General', 'Privileged'], privilegedTypes: ['DTA'] })
  ]);
  assert.equal(general['DTA Training'].text, 'N/A');
  assert.equal(general['DTA Training'].className, 'status not-applicable');
  assert.equal(dta['DTA Training'].text, 'Missing', 'a DTA needs DTA Training');
  assert.equal(dta['8140 Memo'].text, 'N/A', 'a DTA-only privileged user needs no 8140 memo');
});

test('DTA Training is renewed every year and counts toward a DTA’s compliance', async () => {
  const { userIsCompliant } = await import('../app/application/user-compliance.ts');
  registerSystemRequirementPolicies([system]);
  const kinds: [string, string][] = [
      ['SAAR', 'GEN_SAAR'],
      ['DoD Cyber Cert', 'DoD_Cyber_Cert'],
      ['User Agreement', 'User_Agreement'],
      ['Privileged User Training Cert', 'Privileged_User_Training_Cert']
    ],
    files = (date: string) =>
      kinds.map(([kind, token]) => ({ kind, filename: `Tech_Test_(GOV)_${token}_${date}.pdf` })),
    dta = (artifacts: UserRecord['artifacts']) =>
      user('t', 'Tech', {
        roles: ['General', 'Privileged'],
        privilegedTypes: ['DTA'],
        exceptions: [],
        artifacts
      }),
    training = (date: string) => ({
      kind: 'DTA Training',
      filename: `Tech_Test_(GOV)_DTA_Training_${date}.pdf`
    });
  assert.equal(userIsCompliant(dta(files('01OCT2026')), asOf), false, 'DTA Training is missing');
  assert.equal(userIsCompliant(dta([...files('01OCT2026'), training('01OCT2026')]), asOf), true);
  assert.equal(
    userIsCompliant(dta([...files('01OCT2026'), training('01OCT2025')]), asOf),
    false,
    'last year’s DTA Training is overdue'
  );
});

test('current evidence shows the day it falls due, and a SAAR, which never renews, shows none', () => {
  const [signed] = cells([
    user('a', 'Active', {
      artifacts: [
        { kind: 'SAAR', filename: 'Active_Test_(GOV)_GEN_SAAR_01OCT2026.pdf' },
        { kind: 'User Agreement', filename: 'Active_Test_(GOV)_GEN_User_Agreement_01OCT2026.pdf' }
      ]
    })
  ]);
  assert.match(signed['User Agreement'].text, /^CurrentDue .*2027/);
  assert.equal(signed['SAAR'].text, 'On File');
  assert.equal(signed['SAAR'].className, 'status present', 'the pill keeps its colour');
});

test('the user cell carries status, organization and role for narrow windows, where those columns fold away', () => {
  cells([user('t', 'Tech', { roles: ['General', 'Privileged'], privilegedTypes: ['DTA'] })]);
  assert.equal(
    document.querySelector('.row-facts')?.textContent,
    'Active · GOV · General · Privileged · DTA'
  );
  assert.equal(document.querySelectorAll('thead th.col-facts').length, 3);
  assert.equal(document.querySelectorAll('tbody td.col-facts').length, 3);
});
