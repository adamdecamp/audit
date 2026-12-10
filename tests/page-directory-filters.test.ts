import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen } from '@testing-library/react';

// The User Directory's filters on the whole page, over users added through Add User.
const harness = await import('./page-harness.ts');
const { addUser, button, closePage, directoryRows, openMappedPage, settle } = harness;

afterEach(closePage);

const preferencesKey = 'audit-directory-preferences-v1';
const names = () => directoryRows().map(row => row.split(' ').slice(0, 2).join(' '));
const select = (label: string) => {
  if (!screen.queryAllByLabelText(label).length) fireEvent.click(button('More Filters'));
  return screen.getByLabelText(label) as unknown as HTMLSelectElement;
};
async function choose(label: string, value: string) {
  fireEvent.change(select(label), { target: { value } });
  await settle();
}

async function openWithUsers() {
  await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  await addUser({ last: 'Green', first: 'Ann', organization: 'AF', affiliated: 'Navy' });
  assert.deepEqual(names(), ['Brown, Jacob', 'Green, Ann']);
}

test('storage and affiliated organization filters narrow the directory', async () => {
  await openWithUsers();
  await choose('Storage Organization Filter', 'AF');
  assert.deepEqual(names(), ['Green, Ann']);
  await choose('Storage Organization Filter', 'LM');
  assert.deepEqual(names(), ['Brown, Jacob']);
  await choose('Storage Organization Filter', 'All organizations');
  await choose('Affiliated Organization Filter', 'Navy');
  assert.deepEqual(names(), ['Green, Ann']);
});

test('the SAAR and compliance filters, and Reset Filters, which also clears the search', async () => {
  await openWithUsers();
  await choose('SAAR Status Filter', 'SAAR missing');
  assert.deepEqual(names(), []);
  await choose('SAAR Status Filter', 'SAAR present');
  assert.deepEqual(names(), ['Brown, Jacob', 'Green, Ann']);
  fireEvent.click(button('Reset Filters'));
  await settle();

  // Both users still lack training and the user agreement.
  await choose('User Compliance Filter', 'Compliant');
  assert.deepEqual(names(), []);
  await choose('User Compliance Filter', 'Not Compliant');
  assert.deepEqual(names(), ['Brown, Jacob', 'Green, Ann']);
  await choose('User Compliance Filter', 'Compliant');
  fireEvent.change(screen.getByLabelText('Search User Directory'), { target: { value: 'green' } });
  fireEvent.click(button('Reset Filters'));
  await settle();
  assert.equal(select('User Compliance Filter').value, 'All compliance');
  assert.equal(select('SAAR Status Filter').value, 'All SAAR statuses');
  assert.equal(
    (screen.getByLabelText('Search User Directory') as unknown as HTMLInputElement).value,
    ''
  );
  assert.deepEqual(names(), ['Brown, Jacob', 'Green, Ann']);
});

test('a remembered filter this system does not offer counts as All, and applies again once it does', async () => {
  localStorage.setItem(
    preferencesKey,
    JSON.stringify({
      orgFilter: 'AF',
      affiliationFilter: 'Navy',
      privTypeFilter: 'DTA',
      artifactFilter: 'Badge Photo'
    })
  );
  await openMappedPage();
  assert.equal(select('Storage Organization Filter').value, 'All organizations');
  assert.equal(select('Affiliated Organization Filter').value, 'All affiliated organizations');
  assert.equal(select('Artifact Filter').value, 'All artifacts');
  await addUser({ last: 'Brown', first: 'Jacob' });
  assert.deepEqual(names(), ['Brown, Jacob'], 'no remembered filter empties the directory');
  const remembered = JSON.parse(localStorage.getItem(preferencesKey) ?? '{}');
  assert.deepEqual(
    [
      remembered.orgFilter,
      remembered.affiliationFilter,
      remembered.privTypeFilter,
      remembered.artifactFilter
    ],
    ['AF', 'Navy', 'DTA', 'Badge Photo'],
    'the choices themselves are kept'
  );

  await addUser({ last: 'Green', first: 'Ann', organization: 'AF', affiliated: 'Navy' });
  assert.equal(select('Storage Organization Filter').value, 'AF');
  assert.equal(select('Affiliated Organization Filter').value, 'Navy');
  assert.deepEqual(names(), ['Green, Ann']);
});

test('the Compliance column follows Account Status, and the dashboard tiles open the compliance filter alone', async () => {
  await openWithUsers();
  const headings = [...document.querySelectorAll('#user-directory thead th')].map(
    cell => cell.textContent
  );
  assert.equal(headings[headings.indexOf('Account Status') + 1], 'Compliance');
  const complianceCells = [...document.querySelectorAll('#user-directory tbody tr')].map(
    row => row.querySelectorAll('td')[headings.indexOf('Compliance')]?.textContent
  );
  assert.deepEqual(complianceCells, ['Not Compliant', 'Not Compliant']);

  await choose('Storage Organization Filter', 'AF');
  fireEvent.click(screen.getByText('Compliant Users'));
  await settle();
  assert.equal(select('User Compliance Filter').value, 'Compliant');
  assert.equal(
    select('Storage Organization Filter').value,
    'All organizations',
    'other filters reset'
  );
  assert.deepEqual(names(), []);
  fireEvent.click(screen.getByText('Non-Compliant Users'));
  await settle();
  assert.equal(select('User Compliance Filter').value, 'Not Compliant');
  assert.deepEqual(names(), ['Brown, Jacob', 'Green, Ann']);
});
