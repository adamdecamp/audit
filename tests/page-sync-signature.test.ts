import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, within } from '@testing-library/react';
import { MemoryDirectory } from './memory-directory.ts';

// Sync on the whole page for a system that requires a digitally signed User Agreement, set in Manage Systems: an
// unsigned User Agreement is not taken as evidence.
const harness = await import('./page-harness.ts');
const { button, closePage, openMappedPage, saarPdf, settle, until } = harness;

afterEach(closePage);

const dialogNamed = (name: string) =>
  screen.queryAllByRole('dialog', { name })[0] as unknown as HTMLElement | undefined;

async function place(folder: MemoryDirectory, path: string, content: string) {
  const parts = path.split('/');
  let directory = folder;
  for (const part of parts.slice(0, -1))
    directory = await directory.getDirectoryHandle(part, { create: true });
  const writable = await (
    await directory.getFileHandle(parts.at(-1)!, { create: true })
  ).createWritable();
  await writable.write(content);
  await writable.close();
}

async function requireSignedUserAgreement() {
  fireEvent.click(button('Manage Systems'));
  await until(() => screen.queryAllByRole('button', { name: 'Edit' }).length > 0, 'Manage Systems');
  fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
  fireEvent.click(
    screen.getByRole('checkbox', { name: 'User Agreement Must Be Digitally Signed' })
  );
  fireEvent.click(button('Save Changes'));
  await until(() => !screen.queryByRole('button', { name: 'Save Changes' }), 'the system to save');
  fireEvent.keyDown(document, { key: 'Escape' });
  await settle();
}

async function syncReview() {
  fireEvent.click(button(/^Sync$/));
  await until(() => !!dialogNamed('Choose Sync Scope')?.querySelector('h2'), 'Choose Sync Scope');
  const scope = dialogNamed('Choose Sync Scope')!;
  fireEvent.click(within(scope).getByRole('checkbox', { name: /Full Rescan/ }));
  fireEvent.click(button('Start Daily Sync', scope));
  await until(() => !!dialogNamed('Review Sync Results'), 'the Sync review');
  const review = dialogNamed('Review Sync Results')!;
  await until(() => /New Users Discovered/.test(review.textContent ?? ''), 'the new user');
  return review.textContent ?? '';
}

for (const required of [true, false])
  test(`Sync ${required ? 'refuses' : 'accepts'} an unsigned User Agreement when the system ${required ? 'requires' : 'does not require'} a signature`, async () => {
    const folder = new MemoryDirectory('ATLAS');
    await openMappedPage(folder);
    if (required) await requireSignedUserAgreement();
    const lm = 'Organizations/LM';
    await place(
      folder,
      `${lm}/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf`,
      saarPdf('jacob.brown@example.test')
    );
    await place(
      folder,
      `${lm}/LM User Agreement/Brown_Jacob_(LM)_User_Agreement_08JAN2026.pdf`,
      saarPdf('x@example.test')
    );
    const text = await syncReview();
    if (required) {
      assert.match(text, /· 1 evidence file matched/, 'only the SAAR is taken as evidence');
      assert.match(text, /Rejected Files1/);
      assert.match(text, /Rework Corrections1 File/, 'the unsigned file is offered for correction');
    } else {
      assert.match(text, /· 2 evidence files matched/);
      assert.match(text, /Rejected Files0|^(?![\s\S]*Rejected Files)/);
    }
  });
