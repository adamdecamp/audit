import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, within } from '@testing-library/react';
import { MemoryDirectory, filePaths } from './memory-directory.ts';

// Sync on the whole page for a system with its own custom evidence type, added in Manage Systems: its files are read
// by the system's filename code, filed in the type's folder, and matched to users.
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

/** Adds a custom evidence type to the selected system in Manage Systems. */
async function addCustomType(name: string, code: string) {
  fireEvent.click(button('Manage Systems'));
  await until(() => screen.queryAllByRole('button', { name: 'Edit' }).length > 0, 'Manage Systems');
  fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
  fireEvent.click(button('Add Evidence Type'));
  const last = (suffix: string) =>
    [...document.querySelectorAll<HTMLInputElement>(`input[aria-label$="${suffix}"]`)].at(-1)!;
  fireEvent.change(last('Evidence Type Name'), { target: { value: name } });
  fireEvent.change(last('Filename Code'), { target: { value: code } });
  fireEvent.click(button('Save Changes'));
  await until(() => !screen.queryByRole('button', { name: 'Save Changes' }), 'the system to save');
  fireEvent.keyDown(document, { key: 'Escape' });
  await settle();
}

test('Sync files a custom type by the system’s own code and matches it to users', async () => {
  const folder = new MemoryDirectory('ATLAS');
  await openMappedPage(folder);
  await addCustomType('Badge Training', 'BDG_TRN');
  const lm = 'Organizations/LM';
  await place(
    folder,
    `${lm}/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf`,
    saarPdf('jacob.brown@example.test')
  );
  await place(folder, `${lm}/Brown_Jacob_(LM)_BDG_TRN_01OCT2026.pdf`, saarPdf('x@example.test'));
  await place(folder, `${lm}/Gray_Pat_(LM)_BDG_TRN_01OCT2026.pdf`, saarPdf('x@example.test'));

  fireEvent.click(button(/^Sync$/));
  await until(() => !!dialogNamed('Choose Sync Scope')?.querySelector('h2'), 'Choose Sync Scope');
  const scope = dialogNamed('Choose Sync Scope')!;
  fireEvent.click(within(scope).getByRole('checkbox', { name: /Full Rescan/ }));
  fireEvent.click(button('Start Daily Sync', scope));
  await until(() => !!dialogNamed('Review Sync Results'), 'the Sync review');
  const review = dialogNamed('Review Sync Results')!;
  await until(() => /New Users Discovered/.test(review.textContent ?? ''), 'the new users');

  assert.deepEqual(
    filePaths(folder).filter(path => path.startsWith('Organizations/')),
    [
      `${lm}/LM Badge Training/Brown_Jacob_(LM)_BDG_TRN_01OCT2026.pdf`,
      `${lm}/LM Badge Training/Gray_Pat_(LM)_BDG_TRN_01OCT2026.pdf`,
      `${lm}/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf`
    ],
    'loose files with the system’s code are filed in the type’s folder'
  );
  const text = review.textContent ?? '';
  assert.match(
    text,
    /Include New UserBrown_Jacob_\(LM\)_GEN_SAAR_24AUG2026\.pdf[\s\S]*?· 2 evidence files matched/,
    'the SAAR’s user also gets their Badge Training'
  );
  assert.match(
    text,
    /Include New UserSupporting evidence: Gray_Pat_\(LM\)_BDG_TRN_01OCT2026\.pdf[\s\S]*?SAAR and Official Email are Missing · Role: General · 1 evidence file matched/,
    'Badge Training alone proposes its user'
  );
  assert.match(text, /0Not Evidence, Ignored/);
});
