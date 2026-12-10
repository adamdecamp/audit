import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, within } from '@testing-library/react';

// Share with Organizations and Compliance Snapshot on the whole page: each share format opens the window it needs with
// the organizations chosen, and the Reports menu still opens Compliance Snapshot with its usual defaults.
const harness = await import('./page-harness.ts');
const { addUser, button, closePage, openMappedPage, settle, until } = harness;

afterEach(closePage);

const dialogNamed = (name: string) =>
  screen.queryAllByRole('dialog', { name })[0] as unknown as HTMLElement | undefined;
async function openDialog(name: string, open: () => void) {
  open();
  await until(() => !!dialogNamed(name)?.querySelector('h2'), name);
  return dialogNamed(name)!;
}
async function closeDialog(name: string) {
  fireEvent.keyDown(document, { key: 'Escape' });
  await until(() => !dialogNamed(name), `${name} to close`);
}
const checked = (group: HTMLElement) =>
  within(group)
    .getAllByRole('checkbox')
    .filter(box => (box as unknown as HTMLInputElement).checked)
    .map(box => box.closest('label')?.firstChild?.nextSibling?.textContent);

async function openWithUsers() {
  await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  await addUser({ last: 'Green', first: 'Ann', organization: 'AF' });
}
async function shareWith(organization: string) {
  const share = await openDialog('Share with Organizations', () =>
    fireEvent.click(button('Share with Organizations'))
  );
  fireEvent.click(button('Clear', share));
  fireEvent.click(
    within(share).getByRole('checkbox', { name: name => name.startsWith(organization) })
  );
  return share;
}
const emailing = (snapshot: HTMLElement) =>
  (
    within(snapshot).getByRole('checkbox', {
      name: 'Email each organization its own Compliance Snapshot'
    }) as unknown as HTMLInputElement
  ).checked;

test('Create PDF and Email Each Organization open Compliance Snapshot for the organizations chosen', async () => {
  await openWithUsers();
  let share = await shareWith('AF');
  fireEvent.click(button('Create PDF', share));
  let snapshot = await openDialog('Compliance Snapshot', () => undefined);
  assert.deepEqual(
    checked(within(snapshot).getByRole('group', { name: 'Organizations to Report' })),
    ['AF']
  );
  assert.equal(emailing(snapshot), false);
  await closeDialog('Compliance Snapshot');

  share = await shareWith('AF');
  const pdf = share.querySelectorAll('.share-options section')[0] as HTMLElement;
  fireEvent.click(button('Email Each Organization', pdf));
  snapshot = await openDialog('Compliance Snapshot', () => undefined);
  assert.deepEqual(
    checked(within(snapshot).getByRole('group', { name: 'Organizations to Report' })),
    ['AF']
  );
  assert.equal(emailing(snapshot), true);
  await closeDialog('Compliance Snapshot');

  // The Reports menu opens it with its usual defaults: every organization, no email.
  fireEvent.click(screen.getByText('Reports & Oversight'));
  snapshot = await openDialog('Compliance Snapshot', () =>
    fireEvent.click(button('Compliance Snapshot (PDF)'))
  );
  assert.deepEqual(
    checked(within(snapshot).getByRole('group', { name: 'Organizations to Report' })),
    ['AF', 'LM']
  );
  assert.equal(emailing(snapshot), false);
});

test('Create Status File opens the Organization Status File for the one organization chosen', async () => {
  await openWithUsers();
  // LM is not the first organization, so the window shows it only because it was chosen.
  const share = await shareWith('LM');
  const create = button('Create Status File', share);
  fireEvent.click(within(share).getByRole('checkbox', { name: /^AF/ }));
  await settle();
  assert.equal(create.disabled, true, 'a status file is for exactly one organization');
  fireEvent.click(within(share).getByRole('checkbox', { name: /^AF/ }));
  await settle();
  fireEvent.click(create);
  const status = await openDialog('Organization Status File', () => undefined);
  const organization = within(status).getByLabelText(
    'Organization'
  ) as unknown as HTMLSelectElement;
  assert.equal(organization.value, 'LM');
});
