import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';
import type { SystemRecord, UserRecord } from '../app/domain/tracker-models.ts';
import type { PendingSync, ScannedEvidence } from '../app/application/tracker-workflow-types.ts';

// The Sync review window, rendered in a jsdom page: what it reports about the scan, what it preselects, and what
// it hands back when the operator applies the review. Clean Up lists have their own windows inside it.

const { SyncReview } = await import('../app/components/SyncReview.tsx');
const { registerSystemRequirementPolicies } = await import('../app/domain/user-requirements.ts');
const { defaultRequirementPolicy } = await import('../app/domain/requirement-policy.ts');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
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
const gray = { ...brown, id: 'user-2', last: 'Gray', first: 'Pat', email: '', disabled: true };

function pending(more: Partial<PendingSync> = {}): PendingSync {
  return {
    systemId: 'system-1',
    handle: asDirectoryHandle(new MemoryDirectory('SYSTEM')),
    mode: 'daily',
    fullRescan: false,
    syncRunIds: [],
    scanned: 12,
    unchanged: 7,
    validated: 4,
    ignored: 1,
    scanDurationMs: 2345,
    systems: [atlas],
    users: [brown, gray],
    evidence: [],
    externalSharedAdditions: [],
    candidates: [],
    archiveCandidates: [],
    zipCandidates: [],
    reworkCandidates: [],
    collisionCandidates: [],
    newUsers: [],
    disabledStatusUpdates: [],
    reactivationCandidates: [],
    unmatched: [],
    rejected: [],
    contentDuplicates: [],
    identityConflicts: [],
    ...more
  };
}

type Applied = { approved: string[]; reactivated: string[]; discovered: string[] };

function open(sync: PendingSync, busy = false) {
  const applied: Applied[] = [];
  registerSystemRequirementPolicies(sync.systems);
  render(
    h(SyncReview, {
      pending: sync,
      busy,
      onApply: (approved, reactivated, discovered) =>
        void applied.push({
          approved,
          reactivated,
          discovered: discovered.map(item => item.id)
        })
    })
  );
  return applied;
}

const text = () => document.body.textContent ?? '';
const button = (name: string | RegExp) =>
  screen.getByRole('button', { name }) as unknown as HTMLButtonElement;
const checkbox = (name: string | RegExp) =>
  screen.getByRole('checkbox', { name }) as unknown as HTMLInputElement;
const matchedRows = () =>
  [...document.querySelectorAll('.sync-review-list label strong')]
    .map(row => row.textContent ?? '')
    .filter(row => row.startsWith('Matched User Profile'));

test('the review reports what the scan checked, how, and how long it took', () => {
  open(pending());
  assert.equal(screen.getByRole('heading', { level: 2 }).textContent, 'Review Sync Results');
  assert.deepEqual(
    [...document.querySelectorAll('.sync-summary span')].map(item => item.textContent),
    [
      '12Files Scanned',
      '4New or Changed, Validated',
      '7Unchanged, Skipped',
      '1Not Evidence, Ignored'
    ]
  );
  assert.match(text(), /Daily Sync of Atlas finished in 2\.3 seconds\./);
  const rules = document.querySelector('details.sync-rules')!;
  assert.equal(rules.querySelector('summary')?.textContent, 'How Sync checked these files');
  assert.match(rules.textContent ?? '', /The fast path normalized recognizable filenames/);
  assert.match(text(), /No new matched artifact updates were found\./);
  assert.equal(button('Finish Review').disabled, false);
});

test('a quick Legacy Import says so and describes historical recovery', () => {
  open(pending({ mode: 'legacy', scanDurationMs: 400 }));
  assert.match(text(), /Legacy Import of Atlas finished in under a second\./);
  assert.match(
    document.querySelector('details.sync-rules')?.textContent ?? '',
    /Historical recovery was enabled, including tolerant filename normalization/
  );
});

test('the review reports the whole run, including PDF reading, and a matched update due soon', () => {
  open(
    pending({
      scanDurationMs: 300,
      durationMs: 27_400,
      candidates: [
        {
          id: 'candidate-1',
          userId: 'user-1',
          kind: 'DoD Cyber Cert',
          filename: 'Brown_Jacob_(LM)_DoD_Cyber_Cert_24AUG2025.pdf',
          path: 'LM/DoD Cyber Cert',
          status: 'Current',
          dueDays: 18
        }
      ]
    })
  );
  assert.match(text(), /Daily Sync of Atlas finished in 27\.4 seconds\./);
  assert.equal(document.querySelector('.sync-review-list .status')?.textContent, 'Due in 18 Days');
  cleanup();
  open(pending({ scanDurationMs: 300, durationMs: 95_000 }));
  assert.match(text(), /finished in 1 minute 35 seconds\./);
});

test('an issue category opens above the new users and matched updates', () => {
  open(
    pending({
      rejected: [{ filename: 'Bad_File.pdf', path: 'LM/Bad_File.pdf', reason: 'Unreadable PDF.' }]
    } as Partial<PendingSync>)
  );
  fireEvent.click(screen.getByRole('tab', { name: /Rejected Files/ }));
  const headings = [...document.querySelectorAll('h3')].map(item => item.textContent);
  assert.ok(
    headings.indexOf('Rejected Files') < headings.indexOf('New Users Discovered from Evidence')
  );
  assert.ok(headings.indexOf('Rejected Files') < headings.indexOf('Matched Artifact Updates'));
});

test('Start Another Sync asks the page to start over, except while the review is being applied', () => {
  let started = 0;
  const listener = () => void started++;
  window.addEventListener('tracker:start-another-sync', listener);
  try {
    open(pending());
    fireEvent.click(button('Start Another Sync'));
    assert.equal(started, 1);
    cleanup();
    open(pending(), true);
    assert.equal(button('Start Another Sync').disabled, true);
    assert.equal(button('Finishing Review…').disabled, true);
  } finally {
    window.removeEventListener('tracker:start-another-sync', listener);
  }
});

test('matched updates are preselected and show the system’s names for types and roles', () => {
  const applied = open(
    pending({
      systems: [
        {
          ...atlas,
          requirementPolicy: {
            ...structuredClone(defaultRequirementPolicy),
            typeLabels: [{ kind: 'SAAR', label: 'Access Request (DD 2875)' }],
            roleLabels: { Privileged: 'Administrator' }
          }
        }
      ],
      candidates: [
        {
          id: 'candidate-1',
          userId: 'user-1',
          kind: 'SAAR',
          filename: 'Brown_Jacob_(LM)_PRIV_SAAR_24AUG2026.pdf',
          path: 'LM/SAAR',
          status: 'Current',
          email: 'jacob.brown@example.test',
          roles: ['Privileged'],
          privilegedTypes: ['DBA']
        }
      ]
    })
  );
  assert.deepEqual(matchedRows(), [
    'Matched User Profile: Brown, Jacob · LM · jacob.brown@example.test · Access Request (DD 2875)'
  ]);
  assert.match(
    text(),
    /Brown_Jacob_\(LM\)_PRIV_SAAR_24AUG2026\.pdf · Official Email Detected: jacob\.brown@example\.test · Account: Administrator \(_DBA\)/
  );
  fireEvent.click(button('Apply Verified Updates'));
  assert.deepEqual(applied, [{ approved: ['candidate-1'], reactivated: [], discovered: [] }]);
});

test('an operator can leave a matched update out', () => {
  const applied = open(
    pending({
      candidates: [
        {
          id: 'candidate-1',
          userId: 'user-1',
          kind: 'DoD Cyber Cert',
          filename: 'Brown_Jacob_(LM)_DoD_Cyber_Cert_24AUG2026.pdf',
          path: 'LM',
          status: 'Current'
        }
      ]
    })
  );
  fireEvent.click(checkbox(/Brown, Jacob/));
  fireEvent.click(button('Finish Review'));
  assert.deepEqual(applied, [{ approved: [], reactivated: [], discovered: [] }]);
});

test('a disabled user is reactivated only when the operator approves it', () => {
  const sync = pending({
    candidates: [
      {
        id: 'candidate-2',
        userId: 'user-2',
        kind: 'SAAR',
        filename: 'Gray_Pat_(LM)_GEN_SAAR_01SEP2026.pdf',
        path: 'LM/SAAR',
        status: 'Current'
      }
    ],
    reactivationCandidates: [
      {
        userId: 'user-2',
        candidateId: 'candidate-2',
        filename: 'Gray_Pat_(LM)_GEN_SAAR_01SEP2026.pdf',
        userLabel: 'Gray, Pat',
        activeDate: '2026-09-01',
        disabledDate: '2026-03-01'
      }
    ]
  });
  let applied = open(sync);
  assert.match(text(), /Reactivation Approval Required/);
  assert.match(text(), /Active SAAR Date: 2026-09-01 · Recorded Disabled Date: 2026-03-01/);
  assert.equal(checkbox(/Approve Reactivation · Gray, Pat/).checked, false);
  assert.deepEqual(matchedRows(), [], 'its SAAR is not listed as an ordinary update');
  fireEvent.click(button('Finish Review'));
  assert.deepEqual(applied, [{ approved: [], reactivated: [], discovered: [] }]);

  cleanup();
  applied = open(sync);
  fireEvent.click(checkbox(/Approve Reactivation · Gray, Pat/));
  fireEvent.click(button('Apply Verified Updates'));
  assert.deepEqual(applied, [
    { approved: ['candidate-2'], reactivated: ['user-2'], discovered: [] }
  ]);
});

test('accounts a newer disabled SAAR closes are listed before the review is applied', () => {
  open(
    pending({
      disabledStatusUpdates: [
        {
          userId: 'user-1',
          filename: 'Brown_Jacob_(LM)_DISABLED_SAAR.pdf',
          userLabel: 'Brown, Jacob'
        }
      ]
    })
  );
  assert.match(text(), /Disabled Accounts Detected from SAAR History/);
  assert.match(text(), /Brown, Jacob · Brown_Jacob_\(LM\)_DISABLED_SAAR\.pdf/);
  assert.equal(button('Apply Verified Updates').disabled, false, 'the status change is an update');
});

test('new users are applied only once their review is complete', () => {
  const applied = open(
    pending({
      newUsers: [
        {
          id: 'new-1',
          record: { ...brown, id: 'new-1', last: 'Hale', first: 'Sam', email: '' },
          source: 'Hale_Sam_SAAR.pdf',
          missingOfficialEmail: true
        }
      ]
    })
  );
  assert.equal(button('Apply Verified Updates').disabled, true);
  fireEvent.change(screen.getByLabelText('Official Email'), {
    target: { value: 'sam.hale@example.test' }
  });
  fireEvent.click(button('Apply Verified Updates'));
  assert.deepEqual(applied, [{ approved: [], reactivated: [], discovered: ['new-1'] }]);
});

test('completed SAARs are offered for sending', () => {
  open(
    pending({
      completedSaars: [
        {
          id: 'saar-1',
          path: 'LM/SAAR/Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf',
          filename: 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf',
          organization: 'LM',
          sha256: 'a'.repeat(64)
        }
      ]
    })
  );
  assert.equal(
    screen.getByRole('heading', { name: /Completed SAARs to Send/ }).textContent,
    'Completed SAARs to Send (1)'
  );
});

/** A collision between an incoming and an already organized copy of the same readable PDF. */
async function collision() {
  const { PDFDocument } = await import('pdf-lib'),
    document = await PDFDocument.create();
  document.addPage();
  const bytes = await document.save(),
    root = new MemoryDirectory('SYSTEM'),
    evidence = async (id: string, path: string): Promise<ScannedEvidence> => {
      const parts = path.split('/');
      let parent = root;
      for (const part of parts.slice(0, -1))
        parent = await parent.getDirectoryHandle(part, { create: true });
      const handle = await parent.getFileHandle(parts.at(-1)!, { create: true }),
        writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      return {
        id,
        path,
        filename: parts.at(-1)!,
        ref: {
          kind: 'browser',
          path,
          name: parts.at(-1)!,
          parent: parent as unknown as FileSystemDirectoryHandle,
          handle: handle as unknown as FileSystemFileHandle
        }
      };
    };
  const target = 'LM/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf';
  return pending({
    handle: asDirectoryHandle(root),
    collisionCandidates: [
      {
        id: 'collision-1',
        stage: 'Filename Normalization',
        classification: 'Same-Name Conflict',
        kind: 'SAAR',
        incoming: await evidence('incoming', 'LM/scan001.pdf'),
        existing: await evidence('existing', target),
        targetPath: target,
        targetFilename: 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf'
      }
    ]
  });
}

test('a collision PDF opens in a window reserved during the click, before the file is read', async t => {
  const replaced: string[] = [],
    calls: unknown[][] = [],
    later: number[] = [],
    target = {
      closed: false,
      opener: window as unknown,
      document: { title: '', body: { style: { cssText: '' }, textContent: '' } },
      location: { replace: (url: string) => void replaced.push(url) }
    },
    page = window as unknown as { open: (...args: unknown[]) => Window | null },
    { open: windowOpen, setTimeout } = window;
  page.open = (...args) => (calls.push(args), target as unknown as Window);
  // The app frees the PDF's address ten minutes later; run nothing that late so the test can end.
  window.setTimeout = ((run: () => void, delay = 0, ...rest: unknown[]) =>
    delay >= 60_000
      ? later.push(delay)
      : setTimeout(run, delay, ...rest)) as typeof window.setTimeout;
  t.after(() => {
    window.open = windowOpen;
    window.setTimeout = setTimeout;
  });
  open(await collision());
  fireEvent.click(screen.getByRole('tab', { name: /File Collisions/ }));
  fireEvent.click(button('Open Incoming PDF'));
  assert.deepEqual(calls, [['about:blank', '_blank']]);
  assert.equal(target.document.title, 'scan001.pdf Preview');
  assert.ok(!screen.queryByRole('dialog', { name: /PDF Preview/ }), 'no in-page preview meanwhile');

  for (let tries = 0; tries < 400 && !replaced.length; tries++)
    await act(async () => await new Promise(resolve => setTimeout(resolve, 5)));
  assert.match(replaced[0] ?? '', /^blob:.*#view=FitH$/);
  assert.deepEqual(later, [10 * 60 * 1000]);
  assert.ok(!screen.queryByRole('dialog', { name: /PDF Preview/ }));
});

test('without a pop-up window, a collision PDF opens in the page', async () => {
  const page = window as unknown as { open: (...args: unknown[]) => Window | null },
    windowOpen = window.open;
  page.open = () => null;
  try {
    open(await collision());
    fireEvent.click(screen.getByRole('tab', { name: /File Collisions/ }));
    fireEvent.click(button('Open Organized PDF'));
    const dialog = screen.getByRole('dialog', {
      name: 'PDF Preview: Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf'
    });
    assert.match(dialog.textContent ?? '', /Opening and validating the selected PDF…/);
    for (let tries = 0; tries < 400 && !dialog.querySelector('iframe'); tries++)
      await act(async () => await new Promise(resolve => setTimeout(resolve, 5)));
    assert.match(dialog.querySelector('iframe')?.getAttribute('src') ?? '', /^blob:.*#view=FitH$/);
  } finally {
    window.open = windowOpen;
  }
});
