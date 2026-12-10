import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, within } from '@testing-library/react';

// Organization Contacts on the whole page: opened from the User Directory or User Administration, saved to the system,
// and shown read-only in a Read-Only session; Manage Organizations opens the organization folders as well.
const harness = await import('./page-harness.ts');
const { addUser, button, closePage, openMappedPage, settle, until } = harness;

afterEach(closePage);

const dialogNamed = (name: string) =>
  screen.queryAllByRole('dialog', { name })[0] as unknown as HTMLElement | undefined;
async function closeDialog(name: string) {
  fireEvent.keyDown(document, { key: 'Escape' });
  await until(() => !dialogNamed(name), `${name} to close`);
}
const contactsSection = () =>
  screen.getByRole('region', { name: 'Organization Contacts' }) as unknown as HTMLElement;
async function openContactsFromDirectory() {
  fireEvent.click(button('Organization Contacts', document.getElementById('user-directory')!));
  await until(() => screen.queryAllByRole('region', { name: 'Organization Contacts' }).length > 0);
  assert.equal(
    dialogNamed('Organization Contacts')?.querySelector('h2')?.textContent,
    'Organization Contacts',
    'the contacts on their own, not Manage Organizations'
  );
  return contactsSection();
}
const enter = (scope: HTMLElement, label: string, value: string) =>
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } });

test('a contact added from the User Directory is saved to the system and listed for its organization', async () => {
  await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  let contacts = await openContactsFromDirectory();
  fireEvent.click(button('Add Contact', contacts));
  enter(contacts, 'Contact Organization', 'LM');
  enter(contacts, 'Position', 'ISSM');
  enter(contacts, 'Contact Name', 'Dana Reyes');
  enter(contacts, 'Email Address 1', 'dana.reyes@example.test');
  fireEvent.click(button('Save Contact', contacts));
  await until(() => !!within(contactsSection()).queryAllByText('Dana Reyes').length, 'the contact');
  await closeDialog('Organization Contacts');

  // The saved system carries the contact, so it is there when the window opens again.
  contacts = await openContactsFromDirectory();
  const link = within(contacts).getByRole('link', { name: 'dana.reyes@example.test' });
  assert.equal(link.getAttribute('href'), 'mailto:dana.reyes@example.test');
  assert.equal(within(contacts).getByRole('heading', { level: 4 }).textContent, 'LM');
});

test('User Administration opens contacts on their own, or with the organization folders in Manage Organizations', async () => {
  await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  const menu = () =>
    screen.getByText('User Administration').closest('details') as unknown as HTMLElement;
  fireEvent.click(screen.getByText('User Administration'));
  fireEvent.click(button('Organization Contacts', menu()));
  await until(() => !!dialogNamed('Organization Contacts')?.querySelector('h2'));
  assert.equal(
    dialogNamed('Organization Contacts')!.querySelector('h2')?.textContent,
    'Organization Contacts'
  );
  await closeDialog('Organization Contacts');

  fireEvent.click(screen.getByText('User Administration'));
  fireEvent.click(button('Manage Organizations', menu()));
  await until(
    () => !!dialogNamed('Manage Organizations')?.querySelector('h2'),
    'Manage Organizations'
  );
  const manage = dialogNamed('Manage Organizations')!;
  assert.equal(manage.querySelector('h2')?.textContent, 'Manage Organizations');
  await until(
    () => within(manage).queryAllByRole('region', { name: 'Organization Contacts' }).length > 0,
    'the contacts in Manage Organizations'
  );
});

test('a Read-Only session can view contacts but not change them', async () => {
  await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  let contacts = await openContactsFromDirectory();
  fireEvent.click(button('Add Contact', contacts));
  enter(contacts, 'Contact Organization', 'LM');
  enter(contacts, 'Position', 'ISSO');
  enter(contacts, 'Contact Name', 'Lee Park');
  enter(contacts, 'Email Address 1', 'lee.park@example.test');
  fireEvent.click(button('Save Contact', contacts));
  await until(() => !!within(contactsSection()).queryAllByText('Lee Park').length, 'the contact');
  await closeDialog('Organization Contacts');

  fireEvent.click(button('Switch to Read-Only Access'));
  await until(() => !!document.querySelector('main.read-only-mode'), 'Read-Only Access');
  await settle();
  contacts = await openContactsFromDirectory();
  assert.ok(within(contacts).getByText('Lee Park'));
  assert.equal(
    within(contacts).queryAllByRole('button', { name: /Add Contact|Edit|Remove/ }).length,
    0
  );
});
