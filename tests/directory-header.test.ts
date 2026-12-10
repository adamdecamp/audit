import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Filters } from './directory-header-screens.tsx';

// The User Directory header, rendered in a jsdom page with the page's filter state: its actions, Quick Views,
// filters, More Filters, requirement columns, and Reset Filters.

const { DirectoryPage } = await import('./directory-header-screens.tsx');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

function open(header: Parameters<typeof DirectoryPage>[0]['header'] = {}) {
  const events: string[] = [];
  let filters = {} as Filters;
  render(h(DirectoryPage, { events, header, onFilters: next => void (filters = next) }));
  return { events, filters: () => filters };
}

const button = (name: string | RegExp) =>
  screen.getByRole('button', { name }) as unknown as HTMLButtonElement;
const hasButton = (name: string | RegExp) => screen.queryAllByRole('button', { name }).length > 0;
const select = (label: string) => screen.getByLabelText(label) as unknown as HTMLSelectElement;
const options = (label: string) => [...select(label).options].map(option => option.text);
const quickView = (name: string) =>
  within(screen.getByRole('group', { name: 'Quick Views' })).getByRole('button', {
    name
  }) as unknown as HTMLButtonElement;
const pressed = (element: HTMLElement) => element.getAttribute('aria-pressed') === 'true';

test('Full Access offers sharing, export, and adding a user; Read-Only keeps only Organization Contacts', () => {
  const { events } = open();
  for (const [name, event] of [
    ['Organization Contacts', 'contacts'],
    ['Share with Organizations', 'share'],
    ['Export CSV', 'export'],
    ['+ Add User', 'add']
  ]) {
    fireEvent.click(button(name));
    assert.equal(events.at(-1), event, name);
  }
  cleanup();
  open({ canWrite: false });
  assert.ok(hasButton('Organization Contacts'));
  for (const name of ['Share with Organizations', 'Export CSV', '+ Add User'])
    assert.ok(!hasButton(name), name);
});

test('the actions wait for a system, users to share, and visible users to export', () => {
  open({ hasSystem: false, title: undefined });
  assert.equal(
    screen.getByRole('heading', { level: 2 }).textContent,
    'No Information Systems Configured'
  );
  for (const name of [
    'Organization Contacts',
    'Share with Organizations',
    'Export CSV',
    '+ Add User'
  ])
    assert.equal(button(name).disabled, true, name);
  assert.equal(quickView('Overdue').disabled, true);
  cleanup();
  open({ hasUsers: false, hasVisibleUsers: false });
  assert.equal(button('Share with Organizations').disabled, true);
  assert.equal(button('Export CSV').disabled, true);
  assert.equal(button('+ Add User').disabled, false);
});

test('a Quick View starts from the default filters and shows as pressed only on its own', () => {
  const { events, filters } = open({ dueSoonLabel: 'Due Within 45 Days' });
  fireEvent.change(screen.getByLabelText('Search User Directory'), { target: { value: 'brown' } });
  fireEvent.click(quickView('Overdue'));
  assert.equal(filters().query, '', 'the search was reset');
  assert.equal(filters().statusFilter, 'Overdue');
  assert.deepEqual(events, ['filters changed', 'reset']);
  assert.ok(pressed(quickView('Overdue')));
  assert.ok(!pressed(quickView('Not Compliant')));

  fireEvent.click(quickView('Due Within 45 Days'));
  assert.equal(filters().statusFilter, 'Due Within 30 Days', 'the stored key stays the same');
  fireEvent.click(quickView('Not Compliant'));
  assert.equal(filters().complianceFilter, 'Not Compliant');
  assert.equal(filters().statusFilter, 'All statuses');
  assert.ok(pressed(quickView('Not Compliant')));
  assert.equal(button('Reset Filters').disabled, false);
  fireEvent.click(quickView('SAAR Missing'));
  assert.equal(filters().saarFilter, 'SAAR missing');
  assert.equal(select('SAAR Status Filter').value, 'SAAR missing', 'More Filters opens to show it');
  fireEvent.click(quickView('Official Email Missing'));
  assert.equal(filters().emailFilter, 'Official Email missing');
  assert.equal(filters().saarFilter, 'All SAAR statuses');
  assert.ok(pressed(quickView('Official Email Missing')));

  fireEvent.change(select('Compliance Status Filter'), { target: { value: 'Missing' } });
  assert.ok(!pressed(quickView('Official Email Missing')), 'two filters are no Quick View');
  assert.ok(!pressed(quickView('Missing Items')));
});

test('a filter that narrows the list is highlighted, and Reset Filters clears them all', () => {
  const { events, filters } = open();
  assert.equal(button('Reset Filters').disabled, true);
  const search = screen.getByLabelText('Search User Directory') as unknown as HTMLInputElement;
  fireEvent.change(search, { target: { value: '   ' } });
  assert.equal(button('Reset Filters').disabled, true, 'spaces search for nothing');
  assert.ok(!search.classList.contains('active'));
  fireEvent.change(search, { target: { value: 'brown' } });
  assert.ok(search.classList.contains('active'));
  for (const [label, value] of [
    ['User Compliance Filter', 'Compliant'],
    ['Compliance Status Filter', 'Current'],
    ['Storage Organization Filter', 'LM']
  ]) {
    assert.ok(!select(label).classList.contains('active'), label);
    fireEvent.change(select(label), { target: { value } });
    assert.ok(select(label).classList.contains('active'), label);
  }
  assert.equal(events.filter(event => event === 'filters changed').length, 5);
  assert.deepEqual(options('User Compliance Filter'), [
    'Any Compliance',
    'Compliant',
    'Not Compliant'
  ]);
  assert.deepEqual(options('Storage Organization Filter'), ['All Storage Orgs', 'AF', 'LM']);

  fireEvent.click(button('Reset Filters'));
  assert.equal(filters().query, '');
  assert.equal(filters().organizationFilter, 'All organizations');
  assert.equal(button('Reset Filters').disabled, true);
});

test('More Filters opens on request and stays open while one of its filters is set', () => {
  const { filters } = open();
  assert.ok(!screen.queryByLabelText('SAAR Status Filter'));
  fireEvent.click(button('More Filters'));
  assert.equal(button('Fewer Filters').getAttribute('aria-expanded'), 'true');
  assert.deepEqual(options('SAAR Status Filter'), [
    'All SAAR statuses',
    'SAAR missing',
    'SAAR present'
  ]);
  assert.deepEqual(options('Official Email Filter'), [
    'All email statuses',
    'Official Email missing',
    'Official Email present'
  ]);
  fireEvent.change(select('Official Email Filter'), {
    target: { value: 'Official Email missing' }
  });
  fireEvent.change(select('User Status Filter'), { target: { value: 'Disabled users' } });
  const toggle = button(/Fewer Filters/);
  assert.equal(toggle.textContent, 'Fewer Filters (2 Set)');
  assert.equal(toggle.disabled, true, 'a narrowing filter is never hidden');
  assert.ok(toggle.classList.contains('active'));

  fireEvent.click(button('Reset Filters'));
  assert.equal(filters().emailFilter, 'All email statuses');
  assert.equal(button('Fewer Filters').disabled, false);
  fireEvent.click(button('Fewer Filters'));
  assert.ok(!screen.queryByLabelText('SAAR Status Filter'));
});

test('choosing General clears the privileged type filter, which General users do not have', () => {
  const { filters } = open();
  fireEvent.click(button('More Filters'));
  fireEvent.change(select('Privileged User Type Filter'), { target: { value: 'DBA' } });
  assert.equal(filters().privilegedTypeFilter, 'DBA');
  fireEvent.change(select('Role Filter'), { target: { value: 'General' } });
  assert.equal(filters().roleFilter, 'General');
  assert.equal(filters().privilegedTypeFilter, 'All privileged user types');
  assert.ok(!screen.queryByLabelText('Privileged User Type Filter'));
});

test('the filters show the system’s names while keeping the stored values', () => {
  const { filters } = open({
    dueSoonLabel: 'Due Within 45 Days',
    kindLabels: { SAAR: 'Access Request (DD 2875)' },
    roleLabels: { General: 'Standard', Privileged: 'Administrator' }
  });
  assert.deepEqual(options('Compliance Status Filter'), [
    'All Statuses',
    'Missing',
    'Due Within 45 Days',
    'Overdue',
    'Current'
  ]);
  fireEvent.change(select('Compliance Status Filter'), { target: { value: 'Due Within 30 Days' } });
  assert.equal(filters().statusFilter, 'Due Within 30 Days');
  fireEvent.click(button('More Filters'));
  assert.deepEqual(options('Artifact Filter'), [
    'All Artifacts',
    'Access Request (DD 2875)',
    'DoD Cyber Cert',
    'User Agreement'
  ]);
  fireEvent.change(select('Artifact Filter'), { target: { value: 'SAAR' } });
  assert.equal(filters().artifactFilter, 'SAAR');
  assert.deepEqual(options('Role Filter'), ['All Roles', 'Standard', 'Administrator']);
  fireEvent.change(select('Role Filter'), { target: { value: 'Privileged' } });
  assert.equal(filters().roleFilter, 'Privileged');
});

test('requirement columns can be hidden and shown again', () => {
  open();
  const chips = () =>
    within(screen.getByRole('group', { name: 'Requirement Columns' }))
      .getAllByRole('button')
      .map(chip => `${chip.textContent}${pressed(chip) ? '*' : ''}`);
  assert.deepEqual(chips(), ['SAAR*', 'Cyber*', 'Agreement', 'Show All']);
  fireEvent.click(button('SAAR'));
  fireEvent.click(button('Agreement'));
  assert.deepEqual(chips(), ['SAAR', 'Cyber*', 'Agreement*', 'Show All']);
  fireEvent.click(button('Show All'));
  assert.deepEqual(chips(), ['SAAR*', 'Cyber*', 'Agreement*']);
});
