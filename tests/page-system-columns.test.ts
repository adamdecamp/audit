import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, within } from '@testing-library/react';

// A system's evidence types on the whole page: the names and custom types saved in Manage Systems become the User
// Directory's columns, column chips, and Artifact Filter choices.
const harness = await import('./page-harness.ts');
const { addUser, button, closePage, openMappedPage, settle, until } = harness;

afterEach(closePage);

const headings = () =>
  [...document.querySelectorAll('#user-directory thead th')].map(cell => cell.textContent);
const chips = () =>
  within(screen.getByRole('group', { name: 'Requirement Columns' }))
    .getAllByRole('button')
    .map(chip => `${chip.textContent}${chip.getAttribute('aria-pressed') === 'true' ? '*' : ''}`);

async function renameSaarAndAddBadgeTraining() {
  fireEvent.click(button('Manage Systems'));
  await until(() => screen.queryAllByRole('button', { name: 'Edit' }).length > 0, 'Manage Systems');
  fireEvent.click(button('Edit'));
  const enter = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  enter('SAAR Shown As', 'Access Request');
  fireEvent.click(button('Add Evidence Type'));
  enter('New Evidence Type Evidence Type Name', 'Badge Training');
  enter('Badge Training Filename Code', 'Badge_Training');
  fireEvent.click(button('Save Changes'));
  await until(() => !!screen.queryByText('Atlas was updated.'), 'the system to be saved');
  fireEvent.keyDown(document, { key: 'Escape' });
  await settle();
}

test('names and custom types saved in Manage Systems become the directory’s columns and filter choices', async () => {
  await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  assert.ok(headings().includes('SAAR'));
  await renameSaarAndAddBadgeTraining();

  assert.deepEqual(headings().slice(-4), [
    'Access Request',
    'DoD Cyber',
    'User Agreement',
    'Badge Training'
  ]);
  assert.ok(!headings().includes('SAAR'), 'the display name replaces the built-in name');
  // Only columns that apply to a listed user get a switch: nobody here is privileged, so the privileged-user
  // columns, which would show nothing, have none.
  assert.deepEqual(chips(), [
    'Access Request*',
    'DoD Cyber*',
    'User Agreement*',
    'Badge Training*'
  ]);
  if (!screen.queryAllByLabelText('Artifact Filter').length)
    fireEvent.click(button('More Filters'));
  const artifacts = [
    ...(screen.getByLabelText('Artifact Filter') as unknown as HTMLSelectElement).options
  ].map(option => option.text);
  assert.ok(artifacts.includes('Access Request') && artifacts.includes('Badge Training'));
});

test('column chips hide built-in and custom columns, and only the built-in choices are kept', async () => {
  await openMappedPage();
  await addUser({ last: 'Brown', first: 'Jacob' });
  await renameSaarAndAddBadgeTraining();
  fireEvent.click(button('Badge Training'));
  fireEvent.click(button('DoD Cyber'));
  await settle();
  assert.deepEqual(headings().slice(-2), ['Access Request', 'User Agreement']);
  assert.ok(chips().includes('Badge Training'), 'the chip stays, unpressed, to show it again');
  const kept = JSON.parse(localStorage.getItem('audit-directory-preferences-v1') ?? '{}');
  assert.deepEqual(
    kept.visibleColumnKinds,
    ['SAAR', 'User Agreement', '8140 Cert Memo', 'Privileged User Training Cert', 'DTA Training'],
    'stored by built-in kind; a custom type belongs to one system and is not remembered'
  );
  fireEvent.click(button('Badge Training'));
  await settle();
  assert.deepEqual(headings().slice(-3), ['Access Request', 'User Agreement', 'Badge Training']);
  const shown = JSON.parse(localStorage.getItem('audit-directory-preferences-v1') ?? '{}');
  assert.ok(!shown.visibleColumnKinds.includes('Badge Training'));
});
