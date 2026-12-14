import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const appRoot = join(root, 'app');

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return ['.ts', '.tsx'].includes(extname(entry.name)) ? [path] : [];
  });
}

function importsOf(path: string): string[] {
  const source = readFileSync(path, 'utf8');
  return [
    ...source.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?['"]([^'"]+)['"]/g)
  ].map(match => match[1]);
}

function resolvedLocalImport(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return;
  return resolve(dirname(from), specifier).split(sep).join('/');
}

test('lib, domain, application, and infrastructure layers cannot depend on React presentation code', () => {
  const violations: string[] = [];
  for (const path of sourceFiles(appRoot)) {
    const normalized = path.split(sep).join('/');
    const layer = (['lib', 'domain', 'application', 'infrastructure'] as const).find(name =>
      normalized.includes(`/app/${name}/`)
    );
    if (!layer) continue;
    for (const specifier of importsOf(path)) {
      const target = resolvedLocalImport(path, specifier);
      if (!target) continue;
      const presentation =
        ['components', 'hooks', 'services', 'user-guide'].some(folder =>
          target.includes(`/app/${folder}/`)
        ) || /\/app\/page$/.test(target);
      const libViolation = layer === 'lib' && !target.includes('/app/lib/');
      const inwardViolation =
        layer === 'domain' &&
        (target.includes('/app/application/') || target.includes('/app/infrastructure/'));
      const infrastructureToApplication =
        layer === 'infrastructure' && target.includes('/app/application/');
      if (presentation || libViolation || inwardViolation || infrastructureToApplication)
        violations.push(`${relative(root, path)} -> ${specifier}`);
    }
  }
  assert.deepEqual(violations, [], `Layer violations:\n${violations.join('\n')}`);
});

test('every relative import names its file extension, so Node and the bundler resolve it the same way', () => {
  const missing: string[] = [];
  for (const directory of [
    appRoot,
    join(root, 'tests'),
    join(root, 'portable'),
    join(root, 'scripts')
  ])
    for (const path of sourceFiles(directory)) {
      const source = readFileSync(path, 'utf8');
      for (const match of source.matchAll(
        /\b(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"?#]*)['"?#]/g
      ))
        if (!/\.[a-z]+$/i.test(match[1].split('/').pop() ?? ''))
          missing.push(`${relative(root, path)} -> ${match[1]}`);
    }
  assert.deepEqual(
    missing,
    [],
    'Write relative imports with their extension, such as ./lib/filename-utils.ts or ./components/AddUser.tsx.'
  );
});

test('the app root holds only the route files; shared modules live in a layer folder', () => {
  const allowed = new Set([
    'page.tsx',
    'layout.tsx',
    'globals.css',
    'vite-env.d.ts',
    'application',
    'components',
    'data',
    'domain',
    'hooks',
    'infrastructure',
    'lib',
    'services',
    'user-guide',
    'workers'
  ]);
  const unexpected = readdirSync(appRoot).filter(name => !allowed.has(name));
  assert.deepEqual(
    unexpected,
    [],
    'Put a new module in app/lib, domain, application, infrastructure, services, hooks, or components (see docs/ARCHITECTURE.md).'
  );
});

test('no reusable module imports the monolithic route component', () => {
  const violations = sourceFiles(appRoot)
    .filter(path => !path.endsWith(`${sep}page.tsx`))
    .flatMap(path =>
      importsOf(path)
        .filter(specifier => /(?:^|\/)page$/.test(specifier))
        .map(specifier => `${relative(root, path)} -> ${specifier}`)
    );
  assert.deepEqual(violations, []);
});

// TypeScript budgets count code bytes without whitespace, so formatting never moves a file across its limit.
// They were set from the byte limits each file had before Prettier, scaled by the same file's share of
// non-whitespace bytes, and rounded down.
const codeBytes = (file: string) =>
  Buffer.byteLength(readFileSync(join(appRoot, file), 'utf8').replace(/\s+/g, ''));

test('architectural size budgets prevent silent monolith growth', () => {
  const pageBytes = codeBytes('page.tsx');
  const storageLines = readFileSync(
    join(root, 'portable-launcher', 'PortableStorage.cs'),
    'utf8'
  ).split(/\r?\n/).length;
  const launcherLines = readFileSync(join(root, 'portable-launcher', 'Program.cs'), 'utf8').split(
    /\r?\n/
  ).length;
  assert.ok(
    pageBytes <= 27_000,
    `app/page.tsx has ${pageBytes} code bytes; extract behavior before exceeding 27,000.`
  );
  for (const [file, limit] of [
    ['components/PageModals.tsx', 14_500],
    ['services/directory-view.ts', 6_500],
    ['hooks/useDirectoryState.ts', 9_000],
    ['components/UserDirectory.tsx', 4_500],
    ['hooks/useDisplayPreferences.ts', 2_500],
    ['hooks/useSyncJobCheckpoint.ts', 3_000],
    ['services/last-results-session.ts', 4_000],
    ['services/sync-launch.ts', 5_500],
    ['services/directory-export.ts', 3_000],
    ['hooks/useSelectedSystem.ts', 2_500],
    ['hooks/useSystemCommitPayloads.ts', 2_000],
    ['hooks/usePageDialogState.ts', 3_000],
    ['hooks/usePageWindowEvents.ts', 3_000],
    ['hooks/useComplianceHistoryRecording.ts', 2_000],
    ['components/SyncScopeDialog.tsx', 2_000],
    ['services/storage-recovery-session.ts', 7_500],
    ['services/access-mode-session.ts', 10_000],
    ['services/lease-watch.ts', 4_500],
    ['services/notification-drafts.ts', 7_500],
    ['services/organization-notice-drafts.ts', 3_000],
    ['services/page-context.ts', 5_000],
    ['services/session-runtime.ts', 3_000],
    ['services/background-save.ts', 3_000],
    ['services/folder-mapping.ts', 14_000],
    ['services/reconciliation-session.ts', 10_000],
    ['services/session-change-watch.ts', 5_000],
    ['services/session-lifecycle.ts', 14_000],
    ['services/session-shutdown.ts', 12_500],
    ['services/startup-restore.ts', 10_000],
    ['services/storage-session.ts', 28_500],
    ['services/user-record-session.ts', 16_000],
    ['services/workspace-publication.ts', 15_500],
    ['services/storage-maintenance-session.ts', 17_000],
    ['services/sync-session.ts', 42_000],
    ['services/sync-filename-normalization.ts', 10_000],
    ['services/sync-content-renames.ts', 6_500],
    ['services/sync-saar-preparation.ts', 8_500],
    ['services/sync-saar-classification.ts', 4_000],
    ['services/sync-rework-promotion.ts', 8_000],
    ['services/sync-identity-groups.ts', 9_500],
    ['services/sync-apply-collisions.ts', 3_500],
    ['services/sync-apply-moves.ts', 5_000],
    ['services/sync-scan.ts', 13_000],
    ['services/sync-archive-candidates.ts', 3_500],
    ['services/sync-collision-review.ts', 7_000],
    ['services/sync-evidence-matching.ts', 10_500],
    ['services/sync-new-users.ts', 15_500],
    ['services/sync-duplicate-candidates.ts', 4_000],
    ['services/sync-apply-records.ts', 4_500],
    ['services/sync-apply-verification.ts', 12_500],
    ['services/system-record-session.ts', 14_000],
    ['services/system-storage.ts', 38_000],
    ['services/evidence-storage.ts', 1_000],
    ['services/evidence-reading.ts', 6_000],
    ['services/evidence-upload.ts', 19_500],
    ['services/evidence-folders.ts', 6_500],
    ['services/evidence-archive.ts', 24_500],
    ['services/evidence-rework.ts', 14_000],
    ['services/evidence-organize.ts', 21_000],
    ['services/evidence-locations.ts', 9_500],
    ['services/evidence-batches.ts', 7_000]
  ] as const) {
    const bytes = codeBytes(file);
    assert.ok(
      bytes <= limit,
      `app/${file} has ${bytes} code bytes; split it by responsibility before exceeding ${limit}.`
    );
  }
  assert.ok(
    storageLines <= 1_350,
    `PortableStorage.cs is ${storageLines} lines; extract a storage service before exceeding 1,350.`
  );
  // The areas split out of PortableStorage.cs, each with room to grow before it needs splitting again.
  for (const [file, limit] of [
    ['PortableSyncIndex.cs', 680],
    ['PortableEvidenceOperations.cs', 980],
    ['PortableAuditLog.cs', 385],
    ['PortableLeases.cs', 200],
    ['PortableDatabaseSnapshots.cs', 260],
    ['PortablePublishedEvidence.cs', 175],
    ['PortableLocalWorkspace.cs', 455],
    ['PortableTransactions.cs', 130],
    ['PortablePaths.cs', 370],
    ['PortableDirectoryEnumeration.cs', 400],
    ['PortableFileValidation.cs', 400]
  ] as const) {
    const lines = readFileSync(join(root, 'portable-launcher', file), 'utf8').split(/\r?\n/).length;
    assert.ok(
      lines <= limit,
      `${file} is ${lines} lines; split it by responsibility before exceeding ${limit}.`
    );
  }
  assert.ok(
    launcherLines <= 1_065,
    `Program.cs is ${launcherLines} lines; extract endpoint policy before exceeding 1,065.`
  );
  for (const file of [
    'OperatorProfile.cs',
    'PortableOperatorDirectory.cs',
    'PortableEvidenceRelabelRecovery.cs',
    'PortableLastLogon.cs',
    'PortableAuditAnchors.cs',
    'PortableBatchMoves.cs',
    'PortableSyncJob.cs',
    'PortableManifestValidation.cs',
    'PortableWorkspaceReconciliation.cs',
    'PortableLegacyWorkspaceRecovery.cs',
    'PortableOperationReceipts.cs',
    'PortableClientCompatibility.cs',
    'PortableSpeedHelpers.cs',
    'PortableNoticePolicyValidation.cs',
    'OutlookMessageHighlight.cs'
  ]) {
    const lines = readFileSync(join(root, 'portable-launcher', file), 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 300, `${file} is ${lines} lines; keep the launcher capability focused.`);
  }
});

test('tests read the page through readPageSource, so moving code out of page.tsx keeps them valid', () => {
  // These read page.tsx alone on purpose: its size, what it imports, and what it still defines itself.
  const pageOnly = [
    'page-source.ts',
    'sync-batching-timings-split.test.ts',
    'ui-modularization.test.ts',
    // Renders the page instead of reading its text.
    'page-harness.ts',
    // Lints the page itself.
    'react-compiler-coverage.test.ts'
  ];
  const direct = sourceFiles(join(root, 'tests'))
    .filter(path => /app\/page\.tsx'/.test(readFileSync(path, 'utf8')))
    .map(path => relative(join(root, 'tests'), path).split(sep).join('/'))
    .filter(name => !pageOnly.includes(name));
  assert.deepEqual(direct, [], 'read the page with readPageSource() from tests/page-source.ts');
});

test('tests read PortableStorage through readPortableStorageSource, so splitting it keeps them valid', () => {
  const direct = sourceFiles(join(root, 'tests'))
    .filter(path => /portable-launcher\/PortableStorage\.cs'/.test(readFileSync(path, 'utf8')))
    .map(path => relative(join(root, 'tests'), path).split(sep).join('/'));
  assert.deepEqual(
    direct,
    [],
    'read PortableStorage.cs and its partial files with readPortableStorageSource() from tests/portable-storage-source.ts'
  );
});
