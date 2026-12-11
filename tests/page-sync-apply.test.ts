import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, within } from '@testing-library/react';
import { MemoryDirectory } from './memory-directory.ts';

// Applying a Sync review on the whole page when a file changed after the scan: the update that can't be verified is
// held back for retry without rescanning, and the review stays open with it.
const harness = await import('./page-harness.ts');
const { button, closePage, openMappedPage, saarPdf, settle, until } = harness;

afterEach(closePage);

const dialogNamed = (name: string) =>
  screen.queryAllByRole('dialog', { name })[0] as unknown as HTMLElement | undefined;
const saarName = 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf';

async function saarFolder(folder: MemoryDirectory) {
  const organizations = await folder.getDirectoryHandle('Organizations', { create: true }),
    lm = await organizations.getDirectoryHandle('LM', { create: true });
  return (await lm.getDirectoryHandle('LM SAAR', { create: true })) as MemoryDirectory;
}

test('a SAAR removed after the scan holds back only its update, for retry without rescanning', async () => {
  const folder = new MemoryDirectory('ATLAS');
  await openMappedPage(folder);
  const saars = await saarFolder(folder),
    writable = await (await saars.getFileHandle(saarName, { create: true })).createWritable();
  await writable.write(saarPdf('jacob.brown@example.test'));
  await writable.close();

  fireEvent.click(button(/^Sync$/));
  await until(() => !!dialogNamed('Choose Sync Scope')?.querySelector('h2'), 'Choose Sync Scope');
  const scope = dialogNamed('Choose Sync Scope')!;
  fireEvent.click(within(scope).getByRole('checkbox', { name: /Full Rescan/ }));
  fireEvent.click(button('Start Daily Sync', scope));
  await until(() => !!dialogNamed('Review Sync Results'), 'the Sync review');
  const review = dialogNamed('Review Sync Results')!;
  await until(() => /New Users Discovered/.test(review.textContent ?? ''), 'the new user');
  const include = within(review).getByRole('checkbox', {
    name: /Include New User/
  }) as unknown as HTMLInputElement;
  if (!include.checked) fireEvent.click(include);
  await settle();

  await saars.removeEntry(saarName);
  fireEvent.click(button(/^Apply Verified Updates/, review));
  await until(
    () => /available for retry without rescanning/.test(document.body.textContent ?? ''),
    'the apply result'
  );
  const text = document.body.textContent ?? '';
  assert.match(text, /1 failed evidence update remains available for retry without rescanning/);
  assert.match(text, /0 new users/);
  assert.ok(dialogNamed('Review Sync Results'), 'the review stays open with the held-back update');
});
