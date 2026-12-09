import test from 'node:test';
import assert from 'node:assert/strict';
import { asDirectoryHandle, memoryFolderWith } from './memory-directory.ts';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { type ReconciliationContext } from '../app/services/reconciliation-session.ts';

// Reconciliation over a browser-mapped system folder, run through the page's reconciliation service with a stub
// page context and an in-memory folder. A browser folder has no local database, so the run walks the folder.

(globalThis as { window?: unknown }).window = {
  __trackerSessionId: 'test-session',
  setInterval,
  clearInterval
};
const { systemRoots } = await import('../app/services/storage-session.ts');
const { createReconciliationSession } = await import('../app/services/reconciliation-session.ts');

const jacobSaar = 'Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf.zip',
  saarPath = `Organizations/LM/LM SAAR/${jacobSaar}`,
  strayCopy = `Organizations/LM/Old Files/${jacobSaar}`,
  annSaar = 'Organizations/LM/LM SAAR/Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf.zip';

const jacob: UserRecord = {
  id: 'user-1',
  systemId: 'system-1',
  organization: 'LM',
  affiliatedOrganizations: [],
  last: 'Brown',
  first: 'Jacob',
  middle: '',
  email: 'jacob.brown@example.com',
  disabled: false,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: [{ kind: 'SAAR', filename: jacobSaar, path: saarPath }]
};

const system: SystemRecord = {
  id: 'system-1',
  name: 'Alpha',
  type: 'GSS',
  organization: 'LM',
  archived: false
};

/** Runs a reconciliation of Jacob's records against a browser folder holding `paths`, and returns what the page saw. */
async function reconcile(paths: string[]) {
  const folder = await memoryFolderWith(Object.fromEntries(paths.map(path => [path, path])));
  systemRoots().clear();
  systemRoots().set('system-1', asDirectoryHandle(folder));
  const page = {
      issues: [] as { category: string; path?: string }[],
      finished: [] as unknown[][],
      failed: [] as unknown[],
      errors: [] as unknown[]
    },
    context: Partial<ReconciliationContext> = {
      effectiveSelected: 'system-1',
      users: [jacob],
      system,
      reconciliationError: '',
      reconciliationIssues: [],
      reconciliationLoading: false,
      startProcessing: () => undefined,
      updateProcessing: () => undefined,
      finishProcessing: (...args) => void page.finished.push(args),
      failProcessing: (...args) => void page.failed.push(args),
      setReconciliationIssues: issues => void (page.issues = issues as typeof page.issues),
      setReconciliationError: error => void page.errors.push(error),
      setReconciliationReportStatus: () => undefined,
      setReconciliationSavedAt: () => undefined,
      setReconciliationLoading: () => undefined,
      setReconciliationReportGenerating: () => undefined,
      setModal: () => undefined,
      setLastResults: () => undefined
    };
  await createReconciliationSession(context as ReconciliationContext).openReconciliation();
  return page;
}

test('reconciliation runs on a browser-mapped folder without a Full Rescan', async () => {
  const result = await reconcile([saarPath, annSaar]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.errors, ['']);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.finished, [
    [
      'Reconciliation Complete',
      2,
      2,
      '0 review items found; 1 excluded item was ignored; 0 read errors were listed.',
      'files'
    ]
  ]);
});

test('reconciliation on a browser-mapped folder finds copies outside the recorded location', async () => {
  const result = await reconcile([saarPath, strayCopy]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(
    result.issues.map(issue => [issue.category, issue.path?.split(' | ').sort()]),
    [['File Collision', [saarPath, strayCopy].sort()]]
  );
});
