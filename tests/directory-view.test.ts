import test from 'node:test';
import assert from 'node:assert/strict';
import {
  availableDirectoryFilters,
  directorySystemColumns,
  filterDirectoryUsers,
  shownDirectoryColumns
} from '../app/services/directory-view.ts';
import { complianceFilterAll } from '../app/application/user-compliance.ts';
import type { SystemRecord, UserRecord } from '../app/domain/tracker-models.ts';

// Synthetic records only; no operational data.
const system = (id: string, archived = false): SystemRecord => ({
  id,
  name: `Test System ${id}`,
  type: 'Test',
  organization: 'GOV',
  archived
});
const user = (id: string, extra: Partial<UserRecord> = {}): UserRecord => ({
  id,
  systemId: 's1',
  organization: 'Org A',
  affiliatedOrganizations: [],
  last: `Last${id}`,
  first: 'Test',
  middle: '',
  email: `${id}@example.test`,
  disabled: false,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: [],
  ...extra
});
const allFilters = {
  accountFilter: 'All users',
  affiliationFilter: 'All affiliated organizations',
  artifactFilter: 'All artifacts',
  complianceFilter: complianceFilterAll,
  effectiveSelected: 's1',
  emailFilter: 'All email statuses',
  orgFilter: 'All organizations',
  privTypeFilter: 'All privileged user types',
  query: '',
  roleFilter: 'All roles',
  saarFilter: 'All SAAR statuses',
  statusFilter: 'All statuses'
};
const listed = (
  users: UserRecord[],
  filters: Partial<typeof allFilters> = {},
  systems = [system('s1')]
) =>
  filterDirectoryUsers({
    ...allFilters,
    ...filters,
    systemsById: new Map(systems.map(item => [item.id, item])),
    users
  }).map(item => item.id);

test('a remembered Directory filter the selected system does not offer counts as All', () => {
  const lists = {
    orgs: ['Org A'],
    affiliatedOrganizations: ['Acme Contracting'],
    privilegedTypes: ['Database Administrator'],
    effectiveSelected: 's1'
  };
  assert.deepEqual(
    availableDirectoryFilters({
      ...lists,
      orgFilterChoice: 'Org B',
      affiliationFilterChoice: 'Other Contractor',
      privTypeFilterChoice: 'Network Administrator',
      artifactFilterChoice: 'All artifacts'
    }),
    {
      orgFilter: 'All organizations',
      affiliationFilter: 'All affiliated organizations',
      privTypeFilter: 'All privileged user types',
      artifactFilter: 'All artifacts'
    }
  );
  // A choice the system offers is kept, and affiliated organizations match without regard to case.
  assert.deepEqual(
    availableDirectoryFilters({
      ...lists,
      orgFilterChoice: 'Org A',
      affiliationFilterChoice: 'acme contracting',
      privTypeFilterChoice: 'All privileged user types',
      artifactFilterChoice: 'All artifacts'
    }),
    {
      orgFilter: 'Org A',
      affiliationFilter: 'acme contracting',
      privTypeFilter: 'All privileged user types',
      artifactFilter: 'All artifacts'
    }
  );
});

test('the Directory lists only the selected, unarchived system’s users', () => {
  const users = [user('u1'), user('u2', { systemId: 's2' })];
  assert.deepEqual(listed(users), ['u1']);
  assert.deepEqual(listed(users, {}, [system('s1', true)]), []);
});

test('each Directory filter narrows the list', () => {
  const users = [
    user('u1'),
    user('u2', { disabled: true }),
    user('u3', { email: '' }),
    user('u4', { organization: 'Org B' }),
    user('u5', { affiliatedOrganizations: ['Acme Contracting'] }),
    user('u6', { roles: ['General', 'Privileged'] })
  ];
  assert.deepEqual(listed(users), ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
  assert.deepEqual(listed(users, { accountFilter: 'Disabled users' }), ['u2']);
  assert.deepEqual(listed(users, { accountFilter: 'Active users' }), [
    'u1',
    'u3',
    'u4',
    'u5',
    'u6'
  ]);
  assert.deepEqual(listed(users, { emailFilter: 'Official Email missing' }), ['u3']);
  assert.deepEqual(listed(users, { orgFilter: 'Org B' }), ['u4']);
  assert.deepEqual(listed(users, { affiliationFilter: 'acme contracting' }), ['u5']);
  assert.deepEqual(listed(users, { roleFilter: 'Privileged' }), ['u6']);
});

test('the Directory columns follow the system and drop those no listed user needs', () => {
  const columns = directorySystemColumns({
    customColumns: [['Badge Form', 'Badge Form'] as const],
    directoryColumns: [
      ['SAAR', 'SAAR'],
      ['Cyber Awareness', 'DoD Cyber Cert']
    ] as const,
    effectiveSelected: 's1',
    systemsById: new Map([['s1', system('s1')]])
  });
  assert.deepEqual(columns, [
    ['SAAR', 'SAAR'],
    ['Cyber Awareness', 'DoD Cyber Cert'],
    ['Badge Form', 'Badge Form']
  ]);
  const chosen = ['SAAR', 'Badge Form'];
  // With nobody listed, every chosen column shows.
  assert.deepEqual(
    shownDirectoryColumns({ shownColumnKinds: chosen, systemColumns: columns, visible: [] }),
    [
      ['SAAR', 'SAAR'],
      ['Badge Form', 'Badge Form']
    ]
  );
  // A custom type the listed users' system does not require is dropped.
  assert.deepEqual(
    shownDirectoryColumns({
      shownColumnKinds: chosen,
      systemColumns: columns,
      visible: [user('u1')]
    }),
    [['SAAR', 'SAAR']]
  );
});
