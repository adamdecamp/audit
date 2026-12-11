import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, within } from '@testing-library/react';
import { strToU8, zipSync } from 'fflate';
import { MemoryDirectory, filePaths } from './memory-directory.ts';

// Sync on the whole page over a browser-mapped folder, in both modes: which filenames it normalizes, which REWORK files
// it recovers, how it files complete ZIPs, and what it leaves for the operator. PDF text cannot be read in Node, so the
// Document Renamer's PDF reads fail here and only filenames guide it.
const harness = await import('./page-harness.ts');
const { button, closePage, openMappedPage, saarPdf, until } = harness;

afterEach(closePage);

const dialogNamed = (name: string) =>
  screen.queryAllByRole('dialog', { name })[0] as unknown as HTMLElement | undefined;
const zip = (entries: Record<string, string>) =>
  zipSync(Object.fromEntries(Object.entries(entries).map(([name, text]) => [name, strToU8(text)])));

async function place(folder: MemoryDirectory, path: string, content: string | Uint8Array) {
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

const lm = 'Organizations/LM';
const files = {
  // A recognizable name with a spaced date.
  [`${lm}/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_24 AUG 2026.pdf`]: saarPdf('jacob.brown@example.test'),
  // A name the Document Renamer cannot be sure of, at the top of the organization and in its Archive.
  [`${lm}/Brown Jake SAAR GEN 24 AUG 2026.pdf`]: saarPdf('jake.brown@example.test'),
  [`${lm}/LM SAAR Archive/Brown Jake SAAR GEN 24 AUG 2025.pdf`]: saarPdf('jake.brown@example.test'),
  // REWORK files whose names now pass, one only once its date is normalized.
  [`${lm}/REWORK_Smith_Ann_(LM)_GEN_SAAR_01OCT2026.pdf`]: saarPdf('ann.smith@example.test'),
  [`${lm}/REWORK_Hale_Sam_(LM)_GEN_SAAR_01 OCT 2026.pdf`]: saarPdf('sam.hale@example.test'),
  // A complete ZIP with a spaced date, and a ZIP that holds two PDFs.
  [`${lm}/Lane_Kim_(LM)_GEN_SAAR_01 OCT 2026.pdf.zip`]: zip({
    'Lane_Kim_(LM)_GEN_SAAR_01OCT2026.pdf': saarPdf('kim.lane@example.test')
  }),
  [`${lm}/Ford_Lee_(LM)_GEN_SAAR_01OCT2026.pdf.zip`]: zip({
    'a.pdf': saarPdf('lee.ford@example.test'),
    'b.pdf': saarPdf('lee.ford@example.test')
  }),
  // The Template folder holds notice attachments, not evidence.
  'Template/User Agreement.pdf': saarPdf('template@example.test')
};

async function runSync(mode: 'daily' | 'legacy') {
  const folder = new MemoryDirectory('ATLAS');
  await openMappedPage(folder);
  for (const [path, content] of Object.entries(files)) await place(folder, path, content);
  fireEvent.click(button(/^Sync$/));
  await until(() => !!dialogNamed('Choose Sync Scope')?.querySelector('h2'), 'Choose Sync Scope');
  const scope = dialogNamed('Choose Sync Scope')!;
  fireEvent.change(within(scope).getByLabelText('Sync Mode'), { target: { value: mode } });
  fireEvent.click(within(scope).getByRole('checkbox', { name: /Full Rescan/ }));
  fireEvent.click(button(mode === 'daily' ? 'Start Daily Sync' : 'Start Legacy Import', scope));
  await until(() => !!dialogNamed('Review Sync Results'), 'the Sync review');
  const review = dialogNamed('Review Sync Results')!;
  await until(() => /Files Scanned/.test(review.textContent ?? ''), 'the review to show the scan');
  return { folder, review };
}

const tab = (review: HTMLElement, name: RegExp) =>
  within(review)
    .getAllByRole('tab')
    .find(item => name.test(item.textContent ?? ''))!;

for (const mode of ['daily', 'legacy'] as const)
  test(`${mode === 'daily' ? 'Daily Sync' : 'Legacy Import'} normalizes names, recovers corrected REWORK files, and files complete ZIPs`, async () => {
    const { folder, review } = await runSync(mode);
    assert.deepEqual(
      filePaths(folder).filter(path => path.startsWith('Organizations/')),
      [
        `${lm}/Brown Jake_(LM)_SAAR GEN 24AUG2026.pdf`,
        `${lm}/Ford_Lee_(LM)_GEN_SAAR_01OCT2026.pdf.zip`,
        `${lm}/LM SAAR Archive/Brown Jake SAAR GEN 24 AUG 2025.pdf`,
        `${lm}/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf`,
        `${lm}/LM SAAR/Hale_Sam_(LM)_GEN_SAAR_01OCT2026.pdf`,
        `${lm}/LM SAAR/Lane_Kim_(LM)_GEN_SAAR_01OCT2026.pdf.zip`,
        `${lm}/LM SAAR/Smith_Ann_(LM)_GEN_SAAR_01OCT2026.pdf`
      ],
      'the uncertain name is not renamed into a document folder, and nothing in the Archive is touched'
    );
    assert.ok(filePaths(folder).includes('Template/User Agreement.pdf'));
    assert.deepEqual(
      [...review.querySelectorAll('.sync-summary span')].map(item => item.textContent),
      [
        '6Files Scanned',
        '6New or Changed, Validated',
        '0Unchanged, Skipped',
        '0Not Evidence, Ignored'
      ],
      'neither the Archive nor the Template folder is scanned'
    );

    // Each recovered or normalized file proposes its user.
    for (const name of [
      'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf',
      'Smith_Ann_(LM)_GEN_SAAR_01OCT2026.pdf',
      'Hale_Sam_(LM)_GEN_SAAR_01OCT2026.pdf',
      'Lane_Kim_(LM)_GEN_SAAR_01OCT2026.pdf.zip'
    ])
      assert.ok(review.textContent?.includes(`Include New User${name}`), name);

    fireEvent.click(tab(review, /Rework Corrections/));
    assert.match(
      review.textContent ?? '',
      /Brown Jake_\(LM\)_SAAR GEN 24AUG2026\.pdfRecognized as SAAR, but the filename failed the strict canonical [^.]*storage gate\.Destination: Organizations\/LM\/REWORK_Brown Jake_\(LM\)_SAAR GEN 24AUG2026\.pdf/
    );

    fireEvent.click(tab(review, /Rejected Files/));
    const rejected = (review.textContent ?? '').slice(
      (review.textContent ?? '').lastIndexOf('Rejected files are not added')
    );
    assert.match(
      rejected,
      /Ford_Lee_\(LM\)_GEN_SAAR_01OCT2026\.pdf\.zip · Ford_Lee_\(LM\)_GEN_SAAR_01OCT2026\.pdf\.zip must contain exactly one PDF and no other files\./
    );
    // A PDF the Document Renamer could not read is listed with the reason, not silently skipped.
    assert.match(
      rejected,
      /Brown Jake_\(LM\)_SAAR GEN 24AUG2026\.pdf · Document Renamer analysis skipped: /
    );
    assert.match(rejected, /Items 1–2 of 2/);

    const activity = document.querySelector('.operation-history')?.textContent ?? '';
    assert.match(
      activity,
      new RegExp(
        `${mode === 'daily' ? 'Daily Sync' : 'Legacy Import'}: 6 discovered in Entire System in \\d+\\.\\d seconds; 0 unchanged evidence files skipped; 6 new or changed evidence files fully validated;`
      )
    );
    assert.match(
      activity,
      mode === 'daily'
        ? /Unchanged REWORK files used the validated Sync index\./
        : /2 REWORK files were fully revalidated\./
    );
  });

test('mapping a folder creates its Template folder for notice attachments', async () => {
  const folder = await openMappedPage(new MemoryDirectory('ATLAS'));
  assert.ok(folder.children.get('Template') instanceof MemoryDirectory);
});
