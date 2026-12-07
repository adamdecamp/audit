import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch, codeIndex } from './code-match.ts';

const page = readPageSource();
const syncScopeComponent = readFileSync(
  new URL('../app/components/TrackerViewParts.tsx', import.meta.url),
  'utf8'
);
const syncUi = `${page}\n${syncScopeComponent}`;
const launcher = readFileSync(new URL('../portable-launcher/Program.cs', import.meta.url), 'utf8');

test('does not start Sync while restoring, mapping, or selecting a system', () => {
  const between = (start: string, end: string) => {
    const from = codeIndex(page, start);
    assert.ok(from >= 0, `marker not found: ${start}`);
    const to = codeIndex(page, end, from);
    assert.ok(
      to > from + 200,
      `the code after ${start} was not found, so the check would be vacuous`
    );
    return page.slice(from, to);
  };
  const restore = between(
    '||mappingRestoreStarted.current)return;',
    '// Persist only the actively leased system'
  );
  codeMatch(
    restore,
    /mappingRestoreStarted\.current=true/,
    'the slice covers the startup mapping restore'
  );
  const mapping = between('async function mapFolder', 'async function scan');
  const selection = between('async function selectInformationSystem', 'function openUser');
  codeDoesNotMatch(restore, /syncMapped\s*\(/);
  codeDoesNotMatch(mapping, /syncMapped\s*\(/);
  codeDoesNotMatch(selection, /syncMapped\s*\(/);
  assert.match(syncUi, /Sync never starts automatically/);
});

test('offers only entire-system or immediate-organization Sync scope', () => {
  assert.match(syncUi, /<option value="daily">Daily Sync — Fast and Strict<\/option>/);
  assert.match(syncUi, /<option value="legacy">Legacy Import — Historical Recovery<\/option>/);
  assert.match(syncUi, /<option value="system">Entire Information System<\/option>/);
  codeMatch(syncUi, /<option value="organization"[^>]*>One Organization<\/option>/);
  codeMatch(syncUi, /deeper subfolders cannot be selected as a separate scope/);
  codeMatch(
    syncUi,
    /place new evidence directly in the applicable organization folder and leave evidence that needs correction there with REWORK_ at the start of its filename/
  );
  assert.match(
    syncUi,
    /Full Rescan — Inspect Active Document Folders and Ignore Cached Validation/
  );
  codeMatch(page, /dailyIncomingOnly=!legacyImport&&!forceFull/);
  assert.match(page, /Checking organization-root intake files, including REWORK files/);
  codeDoesNotMatch(page, /onClick=\{\(\)=>void sync\(true\)\}/);
});

test('starts another scoped Sync with a fresh review result set', () => {
  const openScope = page.slice(
    codeIndex(page, 'async function openSyncScope'),
    codeIndex(page, 'function stopSync')
  );
  const startSync = page.slice(
    codeIndex(page, 'async function syncMapped'),
    codeIndex(page, 'async function sync(forceFull')
  );
  codeDoesNotMatch(openScope, /if\(pendingSync\).*sync-review/);
  codeMatch(openScope, /setModal\(null\);setSyncScopeOpen\(true\)/);
  assert.match(syncUi, /Fresh Result Set/);
  codeDoesNotMatch(syncUi, /Previous Results Remain Available/);
  codeMatch(
    syncUi,
    /hasPendingResults\?`Start Another \$\{syncModeLabel\(syncMode\)\}`:`Start \$\{syncModeLabel\(syncMode\)\}`/
  );
  codeMatch(startSync, /prior=pendingSyncBySystem\.current\.get\(systemId\)/);
  codeMatch(startSync, /await commitSyncRuns\(h,prior\.syncRunIds\)/);
  assert.match(startSync, /pendingSyncBySystem\.current\.delete\(systemId\)/);
  assert.match(startSync, /setPendingSync\(null\)/);
  assert.ok(
    codeIndex(startSync, 'setPendingSync(null)') < codeIndex(startSync, 'await persistSyncJob')
  );
  assert.match(page, /tracker:start-another-sync/);
  codeMatch(page, />Start Another Sync<\/button>/);
  codeDoesNotMatch(page, /setSyncText\('Review Matches'\)/);
});

test('passes the validated organization scope to every launcher discovery stage', () => {
  assert.match(
    launcher,
    /ScanWithJournal\([^\r\n]+OptionalQueryValue\(target, "organization"\)[^\r\n]+OptionalQueryValue\(target, "legacy"\)/
  );
  assert.match(
    launcher,
    /ListEvidenceLocations\(systemId, OptionalQueryValue\(target, "organization"\), String\.Equals\(OptionalQueryValue\(target, "full"\)/
  );
  assert.match(
    launcher,
    /ProcessReworkRetention\([^\r\n]+OptionalQueryValue\(target, "organization"\)/
  );
  assert.match(launcher, /ProcessReworkRetention\([^\r\n]+OptionalQueryValue\(target, "legacy"\)/);
  codeMatch(
    page,
    /processReworkRetention\(h,controller\.signal,forceFull,organization,legacyImport\)/
  );
});

test('Daily Sync retains renaming while same-year supporting discovery applies to both modes', () => {
  const syncFlow = page.slice(
    codeIndex(page, 'async function syncMapped'),
    codeIndex(page, 'async function sync(forceFull')
  );
  codeMatch(syncFlow, /legacyImport=isLegacyImport\(syncMode\)/);
  codeMatch(
    syncFlow,
    /normalizableByPath=new Map[\s\S]*?for\(const item of scanResult\.evidence\)/
  );
  codeMatch(
    syncFlow,
    /syncRenamerCandidates=scanResult\.evidence\.filter\(item=>shouldReadPdfForFilenameNormalization\(syncMode,item\.unchanged\)/
  );
  codeMatch(syncFlow, /saarPreparations=legacyImport\?/);
  codeMatch(
    syncFlow,
    /sameYearSupportingEvidenceEligible\(item\.filename,scanDate,complianceTimeZoneFor\(sourceSystem\.id\)\)/
  );
  codeDoesNotMatch(syncFlow, /if\(legacyImport\)\{for\(const item of activeEvidence\)/);
  codeMatch(
    syncFlow,
    /requiresSaarFormClassification\(item\.filename\)&&\(legacyImport\|\|!item\.unchanged/
  );
});

test('launch discovers new local organization folders without starting Sync', () => {
  const startup = page.slice(
    codeIndex(page, '// This effect intentionally runs once after hydration'),
    codeIndex(page, '// Persist only the actively leased system')
  );
  assert.match(startup, /setSyncOrganizations\(await organizationFolderNames\(root\)\)/);
  assert.ok(
    codeIndex(startup, 'setSyncOrganizations(await organizationFolderNames(root))') <
      codeIndex(startup, "if(accessMode==='read-only')")
  );
  codeDoesNotMatch(startup, /syncMapped\s*\(/);
});
