import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeLauncher } from './fake-launcher.ts';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { type ReconciliationContext } from '../app/services/reconciliation-session.ts';

// Reconciliation over a portable system folder, run through the page's reconciliation service with a stub page
// context and a fake launcher. The launcher lists the evidence on disk; the stub records what the page is told.

(globalThis as { window?: unknown }).window = {
  __trackerSessionId: 'test-session',
  setInterval,
  clearInterval
};
const { systemRoots } = await import('../app/services/storage-session.ts');
const { createReconciliationSession } = await import('../app/services/reconciliation-session.ts');

const folder = (kind: string) => `Organizations/LM/LM ${kind}`;
const onDisk = (kind: string, filename: string, error?: string) => ({
  name: filename,
  path: `${folder(kind)}/${filename}`,
  ...(error ? { error } : {})
});
const jacobSaar = 'Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf.zip',
  jacobAgreement = 'Brown_Jacob_(LM)_User_Agreement_26AUG2026.pdf.zip',
  annSaar = 'Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf.zip';

const jacob = (artifacts: UserRecord['artifacts']): UserRecord => ({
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
  artifacts
});

const system: SystemRecord = {
  id: 'system-1',
  name: 'Alpha',
  type: 'GSS',
  organization: 'LM',
  archived: false
};

/** Runs a reconciliation of `users` against the files the launcher lists, and returns what the page saw. */
async function reconcile(users: UserRecord[], files: ReturnType<typeof onDisk>[]) {
  systemRoots().clear();
  systemRoots().set('system-1', { kind: 'portable', systemId: 'system-1', name: 'SYSTEM' });
  const launcher = installFakeLauncher('system-1', { locations: () => ({ items: files }) }),
    progress: unknown[][] = [],
    page = {
      issues: [] as { category: string; path?: string }[],
      finished: [] as unknown[][],
      failed: [] as unknown[],
      loading: [] as boolean[]
    },
    context: Partial<ReconciliationContext> = {
      effectiveSelected: 'system-1',
      users,
      system,
      reconciliationError: '',
      reconciliationIssues: [],
      reconciliationLoading: false,
      startProcessing: (...args) => void progress.push(['start', ...args]),
      updateProcessing: (...args) => void progress.push(['update', ...args]),
      finishProcessing: (...args) => void page.finished.push(args),
      failProcessing: (...args) => void page.failed.push(args),
      setReconciliationIssues: issues => void (page.issues = issues as typeof page.issues),
      setReconciliationError: () => undefined,
      setReconciliationReportStatus: () => undefined,
      setReconciliationSavedAt: () => undefined,
      setReconciliationLoading: loading => void page.loading.push(loading as boolean),
      setReconciliationReportGenerating: () => undefined,
      setModal: () => undefined,
      setLastResults: () => undefined
    };
  try {
    await createReconciliationSession(context as ReconciliationContext).openReconciliation();
    await new Promise(resolve => setTimeout(resolve, 0));
  } finally {
    launcher.restore();
  }
  return { ...page, progress, requests: launcher.requests };
}

test('reconciliation checks only evidence of recorded users and counts the rest as ignored', async () => {
  const result = await reconcile(
    [jacob([{ kind: 'SAAR', filename: jacobSaar, path: `${folder('SAAR')}/${jacobSaar}` }])],
    [onDisk('SAAR', jacobSaar), onDisk('SAAR', annSaar)]
  );
  assert.deepEqual(result.failed, []);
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
  assert.deepEqual(result.loading, [true, false]);
});

test('reconciliation lists unreadable evidence only for recorded users', async () => {
  const result = await reconcile(
    [jacob([{ kind: 'SAAR', filename: jacobSaar, path: `${folder('SAAR')}/${jacobSaar}` }])],
    [
      onDisk('SAAR', jacobSaar, 'The archive is damaged.'),
      onDisk('SAAR', annSaar, 'The archive is damaged.')
    ]
  );
  assert.deepEqual(
    result.issues.map(issue => [issue.category, issue.path]),
    [['Rejected Evidence', `${folder('SAAR')}/${jacobSaar}`]]
  );
  assert.match(
    String(result.finished[0]?.[3]),
    /^1 review item found; 1 excluded item was ignored;/
  );
});

test('reconciliation hashes only recorded evidence that has a recorded checksum', async () => {
  const result = await reconcile(
    [
      jacob([
        {
          kind: 'SAAR',
          filename: jacobSaar,
          path: `${folder('SAAR')}/${jacobSaar}`,
          sha256: 'a'.repeat(64)
        },
        {
          kind: 'User Agreement',
          filename: jacobAgreement,
          path: `${folder('User Agreement')}/${jacobAgreement}`
        }
      ])
    ],
    [onDisk('SAAR', jacobSaar), onDisk('User Agreement', jacobAgreement), onDisk('SAAR', annSaar)]
  );
  const read = result.requests
    .filter(request => request.action === 'file')
    .map(request => request.query.get('path'));
  assert.deepEqual(read, [`${folder('SAAR')}/${jacobSaar}`]);
  // The fake launcher has no file contents, so the one hash read fails and is listed.
  assert.equal(result.finished[0]?.[0], 'Reconciliation Complete With Read Errors');
  assert.deepEqual(
    result.issues.map(issue => issue.path),
    [`${folder('SAAR')}/${jacobSaar}`]
  );
});

test('reconciliation reports folder progress without a filename while locating evidence', async () => {
  const result = await reconcile(
    [jacob([{ kind: 'SAAR', filename: jacobSaar, path: `${folder('SAAR')}/${jacobSaar}` }])],
    [onDisk('SAAR', jacobSaar), onDisk('SAAR', annSaar)]
  );
  assert.deepEqual(result.progress, [
    ['start', 'Reconciliation', 'Locating Recorded Evidence', undefined, 'files'],
    ['update', 'Locating Recorded Evidence', 0, 2, undefined, 'files'],
    ['update', 'Locating Recorded Evidence', 1, 2, undefined, 'files'],
    ['update', 'Locating Recorded Evidence', 2, 2, undefined, 'files']
  ]);
});

test('reconciliation saves its result as the last reconciliation for the system', async () => {
  const result = await reconcile(
    [jacob([{ kind: 'SAAR', filename: jacobSaar, path: `${folder('SAAR')}/${jacobSaar}` }])],
    [onDisk('SAAR', jacobSaar)]
  );
  const saved = result.requests.filter(request => request.action === 'last-results');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].method, 'POST');
  const body = saved[0].body as { kind: string; systemId: string; scanned: number; issues: [] };
  assert.equal(body.kind, 'reconciliation');
  assert.equal(body.systemId, 'system-1');
  assert.equal(body.scanned, 1);
  assert.deepEqual(body.issues, []);
});
