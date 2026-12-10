import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen } from '@testing-library/react';

// The dashboard above the User Directory on the whole page: the Compliance Trend follows the directory's filters, and
// the Missing / Due Soon / Overdue tiles prepare email with Full Access or filter the directory when Read-Only.
const harness = await import('./page-harness.ts');
const { addUser, button, closePage, openMappedPage, settle, until } = harness;

afterEach(closePage);

const trendSummary = () =>
  screen.getByRole('region', { name: 'Compliance Trend' }).querySelector('small')?.textContent;
const select = (label: string) => screen.getByLabelText(label) as unknown as HTMLSelectElement;

async function openWithUsers() {
  await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  await addUser({ last: 'Green', first: 'Ann', organization: 'AF' });
}

test('the Compliance Trend charts the active users the User Directory shows', async () => {
  await openWithUsers();
  await until(() => trendSummary() === '2 active users in this system', 'the trend');
  fireEvent.change(select('Storage Organization Filter'), { target: { value: 'AF' } });
  await until(
    () => trendSummary() === '1 active user shown by the User Directory filters',
    'the trend to follow the filter'
  );
});

test('with Full Access the Missing tile prepares compliance email', async () => {
  await openWithUsers();
  fireEvent.click(button(/^Users Missing Items/));
  await until(
    () => screen.queryAllByRole('dialog', { name: 'Prepare Compliance Email' }).length > 0
  );
  assert.equal(select('Compliance Status Filter').value, 'All statuses');
});

test('Read-Only, the Missing tile filters the directory instead of preparing email', async () => {
  await openWithUsers();
  fireEvent.change(select('Compliance Status Filter'), { target: { value: 'Current' } });
  fireEvent.click(button('Switch to Read-Only Access'));
  await until(() => !!document.querySelector('main.read-only-mode'), 'Read-Only Access');
  fireEvent.click(button(/^Users Missing Items/));
  await settle();
  assert.equal(screen.queryAllByRole('dialog', { name: 'Prepare Compliance Email' }).length, 0);
  assert.equal(select('Compliance Status Filter').value, 'Missing');
  assert.equal(harness.directoryRows().length, 2);
});
