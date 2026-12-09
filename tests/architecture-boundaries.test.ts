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
    pageBytes <= 40_000,
    `app/page.tsx has ${pageBytes} code bytes; extract behavior before exceeding 40,000.`
  );
  for (const [file, limit] of [
    ['services/storage-session.ts', 28_500],
    ['services/sync-session.ts', 40_000],
    ['services/sync-collisions.ts', 9_000],
    ['services/sync-organization-moves.ts', 10_500],
    ['services/sync-renames.ts', 15_500],
    ['services/sync-saar-preparation.ts', 9_500],
    ['services/sync-new-users.ts', 13_000],
    ['services/sync-matching.ts', 11_500],
    ['services/sync-identity.ts', 9_500],
    ['services/sync-review-stage.ts', 16_500],
    ['services/sync-apply-discoveries.ts', 5_500],
    ['services/sync-apply-moves.ts', 5_000],
    ['services/sync-apply-users.ts', 6_500],
    ['services/sync-apply-provenance.ts', 6_000],
    ['services/sync-apply-records.ts', 8_500],
    ['services/sync-apply-remaining.ts', 5_500],
    ['services/sync-scan-portable.ts', 6_500],
    ['services/sync-scan-browser.ts', 8_500],
    ['services/workspace-session.ts', 16_500],
    ['services/workspace-recovery.ts', 7_000],
    ['services/workspace-publication.ts', 16_500],
    ['services/workspace-shutdown.ts', 11_000],
    ['services/workspace-map-folder.ts', 12_500],
    ['services/record-edits.ts', 15_000],
    ['services/record-user-edits.ts', 19_000],
    ['services/reports-recovery.ts', 19_500],
    ['services/backup-recovery.ts', 10_500],
    ['components/PageModals.tsx', 16_000],
    ['services/page-actions.ts', 12_500],
    ['services/page-effects.ts', 7_800],
    ['services/mapped-workspace-restore.ts', 12_500],
    ['services/session-effects.ts', 12_000],
    ['services/directory-view.ts', 7_000],
    ['hooks/useDirectoryState.ts', 6_500],
    ['services/system-storage.ts', 38_000],
    ['services/evidence-storage.ts', 86_500]
  ] as const) {
    const bytes = codeBytes(file);
    assert.ok(
      bytes <= limit,
      `app/${file} has ${bytes} code bytes; split it by responsibility before exceeding ${limit}.`
    );
  }
  assert.ok(
    storageLines <= 5_110,
    `PortableStorage.cs is ${storageLines} lines; extract a storage service before exceeding 5,110.`
  );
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
    'PortableClientCompatibility.cs'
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
    'ui-modularization.test.ts'
  ];
  const direct = sourceFiles(join(root, 'tests'))
    .filter(path => /app\/page\.tsx'/.test(readFileSync(path, 'utf8')))
    .map(path => relative(join(root, 'tests'), path).split(sep).join('/'))
    .filter(name => !pageOnly.includes(name));
  assert.deepEqual(direct, [], 'read the page with readPageSource() from tests/page-source.ts');
});
