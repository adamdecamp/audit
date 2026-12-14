import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, within } from '@testing-library/react';

// First-run setup on the whole page: the steps take a new operator from no system to a mapped system with users,
// and the dashboard appears once there is something to measure.
const harness = await import('./page-harness.ts');
const { addSystem, addUser, chooseAccess, closePage, mapFolder, openPage, until } = harness;

afterEach(closePage);

const setup = () =>
  screen.queryByRole('region', { name: /Set up A\.U\.D\.I\.T\.|Open an information system/ });
const currentStep = () =>
  setup()?.querySelector('[aria-current="step"] strong')?.textContent ?? 'none';
const tiles = () => !!document.querySelector('.stats');

test('Full Access walks from adding a system to adding users, then shows the dashboard', async () => {
  await openPage();
  await chooseAccess('Full Access');
  // Full Access opens once its startup check passes; until then the page offers nothing to change.
  await until(() => currentStep() !== 'none', 'the setup steps');
  assert.equal(currentStep(), 'Add your information system');
  assert.ok(within(setup()!).getByRole('button', { name: 'Add a System' }));
  assert.ok(!tiles(), 'no zero tiles before there is a system');

  await addSystem('Atlas');
  assert.equal(currentStep(), "Map the system's folder");
  assert.match(setup()!.textContent ?? '', /Atlas is added\./);
  assert.ok(within(setup()!).getByRole('button', { name: 'Choose the Folder' }));

  await mapFolder();
  assert.equal(currentStep(), 'Add users');
  assert.ok(within(setup()!).getByRole('button', { name: 'Add User' }));
  assert.ok(!tiles());

  await addUser({ last: 'Brown', first: 'Jacob' });
  assert.ok(!setup(), 'setup is done');
  assert.ok(tiles());
});

test('Read-Only Access offers to map an existing system folder', async () => {
  await openPage();
  await chooseAccess('Read-Only Access');
  assert.ok(setup());
  assert.ok(within(setup()!).getByRole('button', { name: 'Map Existing System Folder' }));
});
