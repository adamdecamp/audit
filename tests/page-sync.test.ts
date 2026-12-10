import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, within } from '@testing-library/react';
import { MemoryDirectory } from './memory-directory.ts';

// Sync on the whole page: the operator chooses its scope, the review opens when it finishes, the run is listed in
// Recent Activity, and Start Another Sync begins a fresh result set.
const harness = await import('./page-harness.ts');
const { button, closePage, openMappedPage, saarPdf, until } = harness;

afterEach(closePage);

const dialogNamed = (name: string) =>
  screen.queryAllByRole('dialog', { name })[0] as unknown as HTMLElement | undefined;

async function placeNewSaar(folder: MemoryDirectory) {
  const organizations = await folder.getDirectoryHandle('Organizations', { create: true }),
    lm = await organizations.getDirectoryHandle('LM', { create: true }),
    saars = await lm.getDirectoryHandle('LM SAAR', { create: true }),
    file = await saars.getFileHandle('Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf', { create: true }),
    writable = await file.createWritable();
  await writable.write(saarPdf('jacob.brown@example.test'));
  await writable.close();
}
async function startSync(from: HTMLElement = document.body) {
  fireEvent.click(button(/^Sync$|^Start Another Sync$/, from));
  await until(() => !!dialogNamed('Choose Sync Scope')?.querySelector('h2'), 'Choose Sync Scope');
  return dialogNamed('Choose Sync Scope')!;
}

test('Sync starts from its scope window, opens the review when it finishes, and is listed in Recent Activity', async () => {
  const folder = new MemoryDirectory('ATLAS');
  await openMappedPage(folder);
  await placeNewSaar(folder);
  const scope = await startSync();
  assert.equal(
    within(scope).getByRole('heading', { level: 2 }).textContent,
    'Choose Sync Mode and Scope'
  );
  assert.ok(!within(scope).queryByText(/Fresh Result Set/), 'no earlier results to replace');
  fireEvent.click(within(scope).getByRole('checkbox', { name: /Full Rescan/ }));
  fireEvent.click(button('Start Daily Sync', scope));
  await until(() => !!dialogNamed('Review Sync Results'), 'the Sync review');
  assert.ok(!dialogNamed('Choose Sync Scope'));
  await until(
    () => /1\s*Files Scanned/.test(dialogNamed('Review Sync Results')?.textContent ?? ''),
    'the review to show the scan'
  );
  const activity = document.querySelector('.operation-history') as HTMLElement;
  assert.match(activity.querySelector('summary')?.textContent ?? '', /^Recent Activity · 1$/);
});

test('Start Another Sync closes the review and begins a fresh result set', async () => {
  const folder = new MemoryDirectory('ATLAS');
  await openMappedPage(folder);
  await placeNewSaar(folder);
  let scope = await startSync();
  fireEvent.click(within(scope).getByRole('checkbox', { name: /Full Rescan/ }));
  fireEvent.click(button('Start Daily Sync', scope));
  await until(() => !!dialogNamed('Review Sync Results'), 'the Sync review');

  scope = await startSync(dialogNamed('Review Sync Results'));
  assert.ok(
    !dialogNamed('Review Sync Results'),
    'the review closes rather than staying open behind it'
  );
  assert.ok(within(scope).getByText(/Fresh Result Set/));
  assert.ok(button('Start Another Daily Sync', scope));
});
