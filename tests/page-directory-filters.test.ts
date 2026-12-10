import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen } from '@testing-library/react';

import { filePaths, type MemoryFile } from './memory-directory.ts';

// The User Directory's filters on the whole page, over users added through Add User.
const harness = await import('./page-harness.ts');
const { addUser, button, closePage, directoryRows, openMappedPage, settle, until } = harness;

afterEach(closePage);

const preferencesKey = 'audit-directory-preferences-v1';
const names = () => directoryRows().map(row => row.split(' ').slice(0, 2).join(' '));
const select = (label: string) => {
  if (!screen.queryAllByLabelText(label).length) fireEvent.click(button('More Filters'));
  return screen.getByLabelText(label) as unknown as HTMLSelectElement;
};
/** The directory redraws after a filter change on its own schedule, so wait for the expected rows before checking. */
async function expectRows(expected: string[], message?: string) {
  await until(
    () => JSON.stringify(names()) === JSON.stringify(expected),
    'the directory to redraw'
  ).catch(() => undefined);
  assert.deepEqual(names(), expected, message);
}
async function choose(label: string, value: string) {
  fireEvent.change(select(label), { target: { value } });
  await settle();
}

async function openWithUsers() {
  await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  await addUser({ last: 'Green', first: 'Ann', organization: 'AF', affiliated: 'Navy' });
  await expectRows(['Brown, Jacob', 'Green, Ann']);
}

test('storage and affiliated organization filters narrow the directory', async () => {
  await openWithUsers();
  await choose('Storage Organization Filter', 'AF');
  await expectRows(['Green, Ann']);
  await choose('Storage Organization Filter', 'LM');
  await expectRows(['Brown, Jacob']);
  await choose('Storage Organization Filter', 'All organizations');
  await choose('Affiliated Organization Filter', 'Navy');
  await expectRows(['Green, Ann']);
});

test('the SAAR and compliance filters, and Reset Filters, which also clears the search', async () => {
  await openWithUsers();
  await choose('SAAR Status Filter', 'SAAR missing');
  await expectRows([]);
  await choose('SAAR Status Filter', 'SAAR present');
  await expectRows(['Brown, Jacob', 'Green, Ann']);
  fireEvent.click(button('Reset Filters'));
  await settle();

  // Both users still lack training and the user agreement.
  await choose('User Compliance Filter', 'Compliant');
  await expectRows([]);
  await choose('User Compliance Filter', 'Not Compliant');
  await expectRows(['Brown, Jacob', 'Green, Ann']);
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
  await expectRows(['Brown, Jacob', 'Green, Ann']);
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
  await expectRows(['Brown, Jacob'], 'no remembered filter empties the directory');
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
  await expectRows(['Green, Ann']);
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
  await expectRows([]);
  fireEvent.click(screen.getByText('Non-Compliant Users'));
  await settle();
  assert.equal(select('User Compliance Filter').value, 'Not Compliant');
  await expectRows(['Brown, Jacob', 'Green, Ann']);
});

test('Export CSV saves the filtered users, names the file by organization, and audits the filters', async () => {
  const folder = await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  await addUser({ last: 'Green', first: 'Ann', organization: 'AF' });
  const saved: { name: string; csv: string }[] = [];
  const blobs = new Map<string, Blob>();
  URL.createObjectURL = (blob: Blob) => {
    const url = `blob:test-${blobs.size}`;
    blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = () => undefined;
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    void blobs
      .get(this.href)
      ?.text()
      .then(csv => saved.push({ name: this.download, csv }));
  };
  try {
    await choose('Storage Organization Filter', 'AF');
    await choose('SAAR Status Filter', 'SAAR present');
    fireEvent.click(button('Export CSV'));
    await until(() => saved.length === 1, 'the CSV');
  } finally {
    HTMLAnchorElement.prototype.click = click;
  }
  assert.match(saved[0].name, /^Atlas_AF_Compliance_\d{8}\.csv$/);
  assert.match(saved[0].csv, /Green/);
  assert.doesNotMatch(saved[0].csv, /Brown/);
  const exportEntry = () =>
    filePaths(folder)
      .filter(path => path.startsWith('System/Audit Logs/'))
      .flatMap(path => (folder.at(path) as MemoryFile).text().split('\n'))
      .find(line => line.includes('EXPORT FILTERED USER DIRECTORY CSV'));
  await until(() => !!exportEntry(), 'the export to be audited');
  const entry = exportEntry();
  assert.match(entry ?? '', /SAAR SAAR present; storage organization AF;/);
  assert.match(entry ?? '', /1 users; 1 not compliant/);
});
