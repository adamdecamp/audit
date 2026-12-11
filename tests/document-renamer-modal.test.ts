import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryDirectory, asDirectoryHandle, filePaths } from './memory-directory.ts';
import type { RecognitionAlias, SystemRecord, UserRecord } from '../app/domain/tracker-models.ts';
import type { RequirementPolicy } from '../app/domain/requirement-policy.ts';

// The Document Renamer window, rendered in a jsdom page over an in-memory system folder: the automatic pass over
// high-confidence names, the operator's review of the rest, collisions, and the in-page PDF preview. PDF text
// cannot be read here, so every proposal comes from the filename and folder.

const { DocumentRenamerModal } = await import('../app/components/DocumentRenamerModal.tsx');
const { configureRecognitionAliasBridge } = await import('../app/components/RenamerReview.tsx');
const { systemRoots } = await import('../app/services/storage-session.ts');
const { registerSystemRequirementPolicies } = await import('../app/domain/user-requirements.ts');
const { defaultRequirementPolicy } = await import('../app/domain/requirement-policy.ts');

const page = window as unknown as {
  __trackerSessionId?: string;
  open: (...args: unknown[]) => Window | null;
};
page.__trackerSessionId = 'test-session';
// The app opens previews in a new window when it can; jsdom has none, so the preview opens in the page.
page.open = () => null;

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  systemRoots().clear();
  registerSystemRequirementPolicies([]);
});

const atlas: SystemRecord = {
  id: 'system-1',
  name: 'Atlas',
  type: 'GSS',
  organization: 'LM',
  archived: false
};
const brown = {
  id: 'user-1',
  systemId: 'system-1',
  organization: 'LM',
  affiliatedOrganizations: [],
  last: 'Brown',
  first: 'Jacob',
  middle: '',
  email: 'jacob.brown@example.test',
  disabled: false,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: []
} as UserRecord;
const pdf = '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n';

async function folder(files: string[]) {
  const root = new MemoryDirectory('SYSTEM');
  for (const path of files) {
    const parts = path.split('/');
    let directory = root;
    for (const part of parts.slice(0, -1))
      directory = await directory.getDirectoryHandle(part, { create: true });
    const writable = await (
      await directory.getFileHandle(parts.at(-1)!, { create: true })
    ).createWritable();
    await writable.write(pdf);
    await writable.close();
  }
  return root;
}

async function open(files: string[], system: SystemRecord = atlas, others: SystemRecord[] = []) {
  const directory = await folder(files),
    root = asDirectoryHandle(directory),
    phases: string[] = [],
    savedAliases: { aliases: RecognitionAlias[]; action: string }[] = [];
  systemRoots().set(system.id, root);
  registerSystemRequirementPolicies([system, ...others]);
  configureRecognitionAliasBridge({
    aliases: [],
    users: [brown],
    operator: 'operator',
    save: async (aliases, action) => void savedAliases.push({ aliases, action })
  });
  render(
    h(DocumentRenamerModal, {
      system,
      users: [brown],
      root,
      onProcessing: status => void phases.push(status.phase)
    })
  );
  await until(() => !!screen.queryByRole('button', { name: 'Analyze Again' }));
  return { directory, phases, savedAliases, files: () => filePaths(directory) };
}

const until = async (ready: () => boolean) => {
  for (let tries = 0; tries < 400 && !ready(); tries++)
    await act(async () => await new Promise(resolve => setTimeout(resolve, 5)));
  assert.ok(ready(), 'timed out');
};
const button = (name: string | RegExp) =>
  screen.getByRole('button', { name }) as unknown as HTMLButtonElement;
const stats = () =>
  [...document.querySelectorAll('.renamer-stats span')].map(item => item.textContent);
const message = () => document.querySelector('.renamer-message')?.textContent ?? '';
const card = (filename: string) =>
  [...document.querySelectorAll<HTMLElement>('.renamer-card')].find(
    item => item.querySelector('summary strong')?.textContent === filename
  )!;
const auditLog = (directory: MemoryDirectory) =>
  filePaths(directory)
    .filter(path => /audit/i.test(path))
    .map(path => {
      const node = directory.at(path) as unknown as { text: () => string };
      return node.text();
    })
    .join('\n');

test('a high-confidence name is renamed automatically, audited, and the rest wait for the operator', async () => {
  const run = await open(['LM/Brown_Jacob_(LM)_GEN_SAAR_24 AUG 2026.pdf', 'LM/scan001.pdf']);
  assert.deepEqual(
    run
      .files()
      .filter(path => path.startsWith('LM/'))
      .sort(),
    ['LM/Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf', 'LM/scan001.pdf']
  );
  assert.deepEqual(stats(), [
    '1 Renamed',
    '1 Need Input',
    '0 Collisions',
    '0 ZIPs Skipped',
    '0 Archive Trees Excluded'
  ]);
  assert.equal(
    message(),
    '1 high-confidence PDF was renamed automatically. 1 need operator input; 0 have collisions.'
  );
  assert.match(
    auditLog(run.directory),
    /RENAME PDF WITHOUT CONTENT CHANGE: LM\/Brown_Jacob_\(LM\)_GEN_SAAR_24 AUG 2026\.pdf renamed to LM\/Brown_Jacob_\(LM\)_GEN_SAAR_24AUG2026\.pdf; SHA-256 verified/
  );
  assert.deepEqual(run.phases.slice(-3), [
    'Automatically Renaming High-Confidence PDFs',
    'Automatically Renaming High-Confidence PDFs',
    'Automatic Pass Complete — Operator Review Ready'
  ]);
  const group = screen.getByRole('heading', { name: /Needs Operator Input/ }).closest('section')!;
  assert.equal(within(group).getAllByText('scan001.pdf').length, 1);
  assert.equal(button('Rename 0 Selected PDFs').disabled, true);
});

test('the operator completes a name, selects it, and the reviewed rename approves its pattern', async () => {
  const run = await open(['LM/scan001.pdf']);
  const item = card('scan001.pdf'),
    select = within(item).getByRole('checkbox', {
      name: 'Select scan001.pdf'
    }) as unknown as HTMLInputElement;
  assert.equal(select.disabled, true, 'nothing can be renamed until the name is complete');
  fireEvent.change(within(item).getByLabelText('Last Name'), { target: { value: 'Brown' } });
  fireEvent.change(within(item).getByLabelText('First Name'), { target: { value: 'Jacob' } });
  fireEvent.change(within(item).getByLabelText('Signed / Certification Date'), {
    target: { value: '2026-08-24' }
  });
  fireEvent.change(within(item).getByLabelText('Document Type'), {
    target: { value: 'DoD Cyber Cert' }
  });
  assert.equal(
    item.querySelector('.renamer-target code')?.textContent,
    'Brown_Jacob_(LM)_DoD_Cyber_Cert_24AUG2026.pdf'
  );
  fireEvent.click(select);
  assert.match(
    document.querySelector('.renamer-summary')?.textContent ?? '',
    /1 selected and ready/
  );
  fireEvent.click(button('Rename 1 Selected PDF'));
  await until(() => /selected PDF was renamed/.test(message()));
  assert.equal(message(), '1 selected PDF was renamed and SHA-256 verified.');
  assert.deepEqual(
    run
      .files()
      .filter(path => path.startsWith('LM/'))
      .sort(),
    ['LM/Brown_Jacob_(LM)_DoD_Cyber_Cert_24AUG2026.pdf']
  );
  assert.equal(run.savedAliases.length, 1);
  assert.match(
    run.savedAliases[0].action,
    /^RECOGNITION ALIAS APPROVED: 1 reviewed filename pattern;/
  );
  assert.equal(
    run.savedAliases[0].aliases[0].userId,
    'user-1',
    'the alias names the approved user'
  );
  assert.equal(run.savedAliases[0].aliases[0].systemId, 'system-1');
  assert.match(screen.getByText('No PDFs currently need renaming.').textContent ?? '', /No PDFs/);
});

test('two files that would take the same name are held as collisions, not renamed', async () => {
  const run = await open([
    'LM/Brown_Jacob_(LM)_GEN_SAAR_24 AUG 2026.pdf',
    'LM/Brown Jacob (LM) GEN SAAR 24 AUG 2026.pdf'
  ]);
  assert.deepEqual(
    run
      .files()
      .filter(path => path.startsWith('LM/'))
      .sort(),
    ['LM/Brown Jacob (LM) GEN SAAR 24 AUG 2026.pdf', 'LM/Brown_Jacob_(LM)_GEN_SAAR_24 AUG 2026.pdf']
  );
  assert.deepEqual(stats().slice(0, 3), ['0 Renamed', '0 Need Input', '2 Collisions']);
  const group = screen.getByRole('heading', { name: /Collisions/ }).closest('section')!;
  assert.equal(
    within(group).getAllByText('Duplicate proposed name—review before renaming.').length,
    2
  );
  for (const box of within(group).getAllByRole('checkbox'))
    assert.equal((box as unknown as HTMLInputElement).disabled, true);
});

test('a PDF opens in an in-page preview, with full-size and download links', async () => {
  await open(['LM/scan001.pdf']);
  fireEvent.click(within(card('scan001.pdf')).getByRole('button', { name: 'Open PDF Preview' }));
  await until(() => !!document.querySelector('iframe.evidence-frame'));
  const dialog = screen.getByRole('dialog', { name: 'scan001.pdf Preview' });
  const frame = dialog.querySelector('iframe')!;
  assert.match(frame.getAttribute('src') ?? '', /^blob:.*#zoom=page-width$/);
  const full = within(dialog).getByText('Open Full-Size PDF'),
    download = within(dialog).getByText('Download Validated PDF Copy');
  assert.equal(full.getAttribute('target'), '_blank');
  assert.equal(full.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(download.getAttribute('download'), 'scan001.pdf');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close Preview' }));
  assert.ok(!screen.queryByRole('dialog', { name: 'scan001.pdf Preview' }));
});

test('a PDF that can no longer be read says why its preview is unavailable', async () => {
  const run = await open(['LM/scan001.pdf']);
  // The file was emptied after it was analyzed.
  (run.directory.at('LM/scan001.pdf') as unknown as { bytes: Uint8Array }).bytes = new Uint8Array();
  fireEvent.click(within(card('scan001.pdf')).getByRole('button', { name: 'Open PDF Preview' }));
  await until(() => !!document.querySelector('.renamer-preview-dialog .restore-warning'));

  assert.match(
    document.querySelector('.renamer-preview-dialog .restore-warning')?.textContent ?? '',
    /^Preview Unavailable: Document Renamer preview failed for scan001\.pdf\.[\s\S]*Details: scan001\.pdf is empty or exceeds the 100 MB evidence limit\./
  );
  assert.ok(!document.querySelector('.renamer-preview-dialog iframe'));
});

/** A stand-in for the browser window `window.open` returns, recording what the app does with it. */
function reservedWindow() {
  const replaced: string[] = [],
    calls: unknown[][] = [];
  const target = {
    closed: false,
    opener: window as unknown,
    document: { title: '', body: { style: { cssText: '' }, textContent: '' } },
    location: { replace: (url: string) => void replaced.push(url) }
  };
  page.open = (...args: unknown[]) => {
    calls.push(args);
    return target as unknown as Window;
  };
  // The app frees the PDF's address ten minutes later; run nothing that late so the test can end.
  const setTimeout = window.setTimeout,
    later: number[] = [];
  window.setTimeout = ((run: () => void, delay = 0, ...rest: unknown[]) =>
    delay >= 60_000
      ? later.push(delay)
      : setTimeout(run, delay, ...rest)) as typeof window.setTimeout;
  const restore = () => {
    page.open = () => null;
    window.setTimeout = setTimeout;
  };
  return { target, replaced, calls, later, restore };
}

test('a PDF preview reserves its window during the click, before the file is read, then shows the PDF there', async t => {
  await open(['LM/scan001.pdf']);
  const { target, replaced, calls, later, restore } = reservedWindow();
  t.after(restore);
  fireEvent.click(within(card('scan001.pdf')).getByRole('button', { name: 'Open PDF Preview' }));
  // Browsers allow a pop-up only during the click itself, so the window opens before anything is awaited.
  assert.deepEqual(calls, [['about:blank', '_blank']]);
  assert.ok(target.opener === null, 'the preview window cannot reach back into the app');
  assert.equal(target.document.title, 'scan001.pdf Preview');
  assert.equal(target.document.body.textContent, 'Opening and validating the PDF…');
  assert.ok(
    !document.querySelector('.renamer-preview-dialog'),
    'no in-page preview while the window waits'
  );

  await until(() => replaced.length > 0);
  assert.match(replaced[0], /^blob:.*#view=FitH$/);
  assert.deepEqual(later, [10 * 60 * 1000], 'the PDF’s address is freed after ten minutes');
  assert.ok(!document.querySelector('.renamer-preview-dialog'));
});

test('a PDF that cannot be read says why in the reserved preview window', async t => {
  const run = await open(['LM/scan001.pdf']);
  (run.directory.at('LM/scan001.pdf') as unknown as { bytes: Uint8Array }).bytes = new Uint8Array();
  const { target, replaced, restore } = reservedWindow();
  t.after(restore);
  fireEvent.click(within(card('scan001.pdf')).getByRole('button', { name: 'Open PDF Preview' }));
  await until(() => target.document.title === 'PDF Preview Unavailable');
  assert.match(
    target.document.body.textContent,
    /Document Renamer preview failed for scan001\.pdf\.[\s\S]*scan001\.pdf is empty or exceeds the 100 MB evidence limit\./
  );
  assert.deepEqual(replaced, []);
  assert.ok(!document.querySelector('.renamer-preview-dialog'));
});

test('only the system’s own types are offered, by its own names', async () => {
  const policy: RequirementPolicy = {
    ...structuredClone(defaultRequirementPolicy),
    customTypes: [{ name: 'Badge Training', code: 'Badge_Training' }],
    typeLabels: [{ kind: 'SAAR', label: 'Access Request (DD 2875)' }]
  };
  await open(['LM/scan001.pdf'], { ...atlas, requirementPolicy: policy });
  const kinds = within(card('scan001.pdf')).getByLabelText(
    'Document Type'
  ) as unknown as HTMLSelectElement;
  const shown = [...kinds.options].map(option => option.text);
  assert.ok(shown.includes('Badge Training'));
  assert.ok(shown.includes('Access Request (DD 2875)'));
  assert.ok(!shown.includes('SAAR'));
});

test('a type only another system defines is not offered, and its code is not read as a type', async () => {
  const bravo: SystemRecord = {
    ...atlas,
    id: 'system-2',
    name: 'Bravo',
    requirementPolicy: {
      ...structuredClone(defaultRequirementPolicy),
      customTypes: [{ name: 'Badge Training', code: 'Badge_Training' }]
    }
  };
  await open(['LM/Brown_Jacob_(LM)_Badge_Training_01OCT2026.pdf'], atlas, [bravo]);
  const item = card('Brown_Jacob_(LM)_Badge_Training_01OCT2026.pdf'),
    kinds = within(item).getByLabelText('Document Type') as unknown as HTMLSelectElement;
  assert.ok(![...kinds.options].some(option => option.value === 'Badge Training'));
  assert.equal(kinds.value, '', 'the operator chooses one of Atlas’s types');
  assert.deepEqual(stats().slice(0, 2), ['0 Renamed', '1 Need Input']);
});

test('with nothing to rename the window says so', async () => {
  await open(['LM/Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf']);
  assert.equal(
    message(),
    'No nonstandard loose PDF filenames were found in the active evidence folders.'
  );
  assert.ok(screen.getByText('No PDFs currently need renaming.'));
});

test('a name that needs review is proposed but left for the operator, and skipped files are counted', async () => {
  const run = await open([
    'LM/Brown Jake SAAR GEN 24 AUG 2026.pdf',
    'LM/SAAR Archive/old scan.pdf',
    'LM/bundle.zip'
  ]);
  assert.deepEqual(stats(), [
    '0 Renamed',
    '1 Need Input',
    '0 Collisions',
    '1 ZIPs Skipped',
    '1 Archive Trees Excluded'
  ]);
  assert.ok(run.files().includes('LM/Brown Jake SAAR GEN 24 AUG 2026.pdf'));
  const item = card('Brown Jake SAAR GEN 24 AUG 2026.pdf');
  assert.equal(
    item.querySelector('.renamer-target code')?.textContent,
    'Brown_Jake_(LM)_GEN_SAAR_24AUG2026.pdf'
  );
  assert.equal(item.querySelector('summary .status')?.textContent, 'Review');
});

test('only the selected rows are renamed, and a PDF that moved away is flagged for another analysis', async () => {
  const run = await open([
    'LM/Brown Jake SAAR GEN 24 AUG 2026.pdf',
    'LM/Jacob Brown SAAR GEN 24AUG2026.pdf',
    'LM/scan001.pdf'
  ]);
  assert.match(
    document.querySelector('.renamer-summary')?.textContent ?? '',
    /0 selected and ready/
  );
  // Another workstation moves one PDF away before this operator applies the review.
  await (run.directory.at('LM') as MemoryDirectory).removeEntry('scan001.pdf');
  fireEvent.click(
    within(card('Jacob Brown SAAR GEN 24AUG2026.pdf')).getByRole('checkbox', {
      name: 'Select Jacob Brown SAAR GEN 24AUG2026.pdf'
    })
  );
  fireEvent.click(button('Rename 1 Selected PDF'));
  await until(() => /selected PDF was renamed/.test(message()));
  assert.deepEqual(
    run
      .files()
      .filter(path => path.startsWith('LM/'))
      .sort(),
    ['LM/Brown Jake SAAR GEN 24 AUG 2026.pdf', 'LM/Jacob_Brown_(LM)_GEN_SAAR_24AUG2026.pdf']
  );
  assert.match(
    card('scan001.pdf').textContent ?? '',
    /Metadata verification could not find this PDF at its analyzed location\. Choose Analyze Again before taking action\./
  );
});
