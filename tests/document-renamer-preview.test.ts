import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch, codeMatchText } from './code-match.ts';

const page = readPageSource();
const operatorHeader = readFileSync(
  new URL('../app/components/OperatorDashboardHeader.tsx', import.meta.url),
  'utf8'
);
const dashboard = `${page}\n${operatorHeader}`;
const styles = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
const versions = readFileSync(new URL('../app/lib/version.ts', import.meta.url), 'utf8');
const launcher = readFileSync(new URL('../portable-launcher/Program.cs', import.meta.url), 'utf8');
const operationalPanels = readFileSync(
  new URL('../app/components/OperationalPanels.tsx', import.meta.url),
  'utf8'
);

// Reserving the preview window during the click, and opening the PDF in the page when pop-ups are blocked, are run in
// tests/document-renamer-modal.test.ts and tests/sync-review.test.ts.

test('Document Renamer keeps a full-window in-app fallback when popups are blocked', () => {
  codeMatch(
    page,
    /backdropClassName="renamer-preview-overlay" contentClassName="renamer-preview-dialog"/
  );
  // The in-page preview itself is rendered in tests/document-renamer-modal.test.ts.
  assert.match(
    styles,
    /\.renamer-preview-overlay\{position:fixed!important;inset:0!important;z-index:60;/
  );
  assert.match(
    styles,
    /\.renamer-preview-dialog\{position:fixed;inset:0;display:flex;flex-direction:column;width:100vw;max-width:none;height:100vh;height:100dvh/
  );
});

// Preview failures and full-size access are rendered in tests/document-renamer-modal.test.ts.

test('SAAR form identity is fallback-only in Document Renamer', () => {
  codeMatch(page, /applySaarFormFallback\(parsedAnalysis,form\.identity,form\.organization\)/);
  codeDoesNotMatch(page, /first:identity\?\.first\?\?parsedAnalysis\.first/);
});

test('browser Sync caches unchanged Rework in Daily Sync and revalidates it in Legacy Import', () => {
  codeMatch(
    page,
    /reworkEvidence=insideOrganizationRework\(path\),cached=!\(legacyImport&&reworkEvidence\)&&!!previous/
  );
});

test('Daily Sync normalizes filenames while Legacy Import retains corrected Rework recovery', () => {
  const normalizable =
    codeMatchText(page, /const normalizableByPath=[\s\S]*?const filenameRenames=/)?.[0] ?? '';
  const saarPreparation =
    codeMatchText(page, /saarPreparations=[\s\S]*?formSaarPreparations=/)?.[0] ?? '';
  assert.ok(normalizable, 'Sync normalization wiring was not found.');
  assert.ok(saarPreparation, 'SAAR preparation wiring was not found.');
  codeMatch(normalizable, /for\(const item of scanResult\.evidence\)/);
  codeMatch(normalizable, /legacyImport\|\|!rejected\.unchanged/);
  codeDoesNotMatch(normalizable, /!insideOrganizationRework/);
  codeDoesNotMatch(saarPreparation, /!insideOrganizationRework/);
  assert.match(page, /normalizedSourcePaths\.add\(scanPathKey\(previousPath\)\)/);
  assert.match(page, /promotedSourcePaths\.add\(scanPathKey\(source\)\)/);
  codeMatch(
    page,
    /if\(!normalizedSourcePaths\.has\(key\)&&!known\.has\(key\)\)scanResult\.rejected\.push\(rejection\)/
  );
  codeMatch(
    page,
    /if\(!promotedSourcePaths\.has\(key\)&&!known\.has\(key\)\)scanResult\.rejected\.push\(rejection\)/
  );
});

test('both Sync modes normalize complete noncanonical ZIP names before routing ambiguous ZIPs to Rework', () => {
  const invalidZipGate =
    codeMatchText(page, /const invalidZipCorrections:[\s\S]*?invalidZipPaths=/)?.[0] ?? '';
  const normalizable =
    codeMatchText(page, /const normalizableByPath=[\s\S]*?const filenameRenames=/)?.[0] ?? '';
  assert.ok(invalidZipGate, 'The invalid ZIP gate was not found.');
  codeMatch(
    invalidZipGate,
    /zipFilenameNeedsRework\(item\.filename,folderOrganization,systemId\)&&!canonicalEvidenceFilename\(item\.filename,folderOrganization,systemId\)/
  );
  assert.ok(normalizable, 'The shared PDF and ZIP normalization collection was not found.');
  assert.match(normalizable, /scanResult\.evidence/);
  assert.match(normalizable, /!invalidZipPaths\.has/);
});

test('disabled users retain supporting-artifact status for reactivation review', () => {
  // A disabled user's statuses in the directory and its export, and their disabled SAAR, are run in
  // tests/user-directory-table.test.ts, tests/directory-csv.test.ts, and tests/user-status-association.test.ts.
  // Keeping references to the archived copies is run in tests/pending-evidence-moves.test.ts.
  codeDoesNotMatch(page, /recoverDisabledEvidenceStatus\(/);
  codeDoesNotMatch(page, /archive-locations\?organization=/);
  codeDoesNotMatch(page, /artifacts:user\.artifacts\.filter\(artifact=>!disabledSaarFilename/);
  codeDoesNotMatch(page, /if\(u\.disabled\)continue/);
  // Sync review's reactivation approval is rendered in tests/sync-review.test.ts.
  assert.match(page, /successfulReactivationIds/);
});

// DTA Training as an annual DTA requirement in the directory and in compliance is run in
// tests/user-directory-table.test.ts.

test('manual and synchronized evidence use organization-prefixed document folders', () => {
  codeMatch(
    page,
    /function evidenceStoragePath[\s\S]*?organizationArtifactStorageFolder\(kind,user\.organization\)/
  );
  codeMatch(
    page,
    /const documentDir=await organizationDir\.getDirectoryHandle\(folder,\{create:true\}\)/
  );
  codeMatch(
    page,
    /canonicalFolder=folder&&organizationArtifactStorageFolder\(folder,folderOrganization\)/
  );
  // A new organization's document folders are created in tests/browser-storage-folders.test.ts.
});

test('browser operational JSON is stored beneath System', () => {
  // Moving older operational files into System is run in tests/browser-storage-folders.test.ts.
  assert.match(page, /browserOperationalDirectory\(root\)[\s\S]*?manifestFilename/);
  assert.match(page, /browserOperationalDirectory\(root\)[\s\S]*?syncIndexFilename/);
});

test('incremental Sync uses a validation-only cache version and reports fast-path counts', () => {
  codeMatch(versions, /export const evidenceValidationCacheVersion=/);
  codeMatch(page, /readSyncIndex\(JSON\.parse\(text\),evidenceValidationCacheVersion\)/);
  codeMatch(page, /createSyncIndex\(evidenceValidationCacheVersion,files\)/);
  codeMatch(
    page,
    /scan\?rules=\$\{encodeURIComponent\(evidenceValidationCacheVersion\)\}.*&legacy=\$\{legacyImport\?'1':'0'\}/
  );
  // The scan summary in Recent Activity is run in tests/page-sync-normalization.test.ts.
  assert.match(page, /Daily Archive preflight already completed;/);
});

test('dashboard reports user-level compliance and age never removes overdue evidence', () => {
  codeDoesNotMatch(page, /Current Records/);
  codeMatch(
    readFileSync(new URL('../app/application/user-compliance.ts', import.meta.url), 'utf8'),
    /required\.length>0&&required\.every\(kind=>statusFor\(user,kind,asOf\)==='Current'\)/
  );
  codeMatch(page, /archiveCandidates=distinctByPath\(duplicateCandidates\)/);
  codeDoesNotMatch(page, /Recognizable filename date is more than 90 days overdue/);
});

test('Inspection Package is removed while core audit and reporting controls remain', () => {
  codeDoesNotMatch(dashboard, /Inspection Package|generateInspectionPackage|inspection-package/);
  codeDoesNotMatch(
    dashboard,
    />Release Health</,
    'Release Health was removed; Verify Storage still checks the database, backup, and audit chain'
  );
});

test('location refresh and discovery workflows use metadata without reopening every PDF', () => {
  codeMatch(page, /portableRequest\(root,`locations\?full=\$\{fullRescan/);
  codeMatch(
    page,
    /Refreshing Current Evidence Locations[\s\S]*?refreshEvidenceLocations\(pendingSync\.handle/
  );
  codeMatch(
    page,
    /Refreshing Stale Evidence References[\s\S]*?refreshEvidenceLocations\(pendingSync\.handle/
  );
  assert.match(page, /async function discoverRenamerPdfs[\s\S]*?refreshEvidenceLocations\(root\)/);
  assert.match(page, /async function openReconciliation[\s\S]*?refreshEvidenceLocations\(root/);
  codeDoesNotMatch(
    page,
    /Refreshing Current Evidence Locations[\s\S]{0,500}?scan\(pendingSync\.handle/
  );
  codeDoesNotMatch(
    page,
    /Refreshing Stale Evidence References[\s\S]{0,500}?scan\(pendingSync\.handle/
  );
});

test('Document Renamer automatically applies unique high-confidence names and verifies by metadata only', () => {
  // The automatic pass and the operator's review are run in tests/document-renamer-modal.test.ts.
  codeMatch(page, /reconcileMetadata\(automatic\.remaining,verification\)/);
  codeMatch(page, /Unique high-confidence results are renamed automatically/);
  assert.match(styles, /\.renamer-stats\{/);
});

test('Sync applies the shared Document Renamer analysis to changed noncanonical PDFs', () => {
  const shared =
    page.match(/async function analyzeRenamerPdf[\s\S]*?function DocumentRenamerModal/)?.[0] ?? '';
  const sync =
    codeMatchText(page, /const syncRenamerCandidates=[\s\S]*?const saarReads=/)?.[0] ?? '';
  const manual =
    codeMatchText(page, /const batch=remaining\.slice[\s\S]*?saveRenamerQueue/)?.[0] ?? '';
  assert.ok(shared, 'The shared Document Renamer PDF analysis routine was not found.');
  assert.ok(sync, 'The Sync Document Renamer stage was not found.');
  assert.match(sync, /!insideArchiveTree\(item\.path\)/);
  codeDoesNotMatch(sync, /!item\.unchanged\|\|insideOrganizationRework\(item\.path\)/);
  codeMatch(
    sync,
    /analyzeRenamerPdf\(candidate,sourceUsers,h\.name,recognitionAliases,controller\.signal\)/
  );
  // Renaming only high-confidence names, and listing PDFs the renamer could not read, are run in
  // tests/page-sync-normalization.test.ts.
  assert.match(sync, /renamedDuringSync\+\+/);
  codeMatch(manual, /analyzeRenamerPdf\(candidate,users,root\.name,aliases\)/);
});

test('the manual Document Renamer button is removed while both Sync modes retain automatic normalization', () => {
  const header = readFileSync(
      new URL('../app/components/OperatorDashboardHeader.tsx', import.meta.url),
      'utf8'
    ),
    toolbarStart = header.indexOf('<header className="app-bar">');
  assert.ok(toolbarStart >= 0, 'the app bar and toolbar are rendered by OperatorDashboardHeader');
  // The app bar (with the menus) and the toolbar (with the system picker and daily actions) together.
  const toolbar = header.slice(
    toolbarStart,
    header.indexOf('</section>', header.indexOf('<section className="toolbar">'))
  );
  assert.ok(
    toolbar.length > 500 &&
      /Information System/.test(toolbar) &&
      /User Administration/.test(toolbar) &&
      /System Tools/.test(toolbar),
    'the app bar and toolbar were found, so the checks below are not vacuous'
  );
  codeDoesNotMatch(toolbar, /Document Renamer/);
  codeDoesNotMatch(toolbar, /setModal\('renamer'\)/);
  assert.match(page, /Sync Document Renamer/);
  assert.match(page, /Applying Document Renamer Rules/);
});

test('Reconciliation provides a PDF correction report and the redundant Audit Evidence workflow is absent', () => {
  assert.match(page, /async function generateReconciliationReport/);
  assert.match(operationalPanels, /Generate PDF Report/);
  codeDoesNotMatch(page, />Audit Evidence</);
  codeDoesNotMatch(page, /function EvidenceAuditModal/);
});

test('paperwork draft preparation is recorded in the User Record and cleared by updates', () => {
  // Recording a draft batch in each User Record is run in tests/message-automation.test.ts.
  assert.match(page, /Paperwork Notification History/);
  codeMatch(
    page,
    /notificationHistory=\(draft\.changes\?\?\[\]\)\.filter\(isComplianceNotificationChange\)/
  );
  // Clearing the history when the User Record is saved is run in tests/user-record-session.test.ts.
});

test('individual User Record drafts include all actionable requirements and prior-contact count', () => {
  const userModal = page.slice(
    page.indexOf('function UserModal('),
    page.indexOf('function MessageAutomation(')
  );
  assert.match(userModal, /Previously Drafted Emails For Current Requirements/);
  assert.match(userModal, /Prepare Outlook Draft/);
  codeMatch(userModal, /notificationIssues:NotificationIssue\[\]/);
  // The contact attempt in the subject and body, the templates, and the audited system are run in
  // tests/notification-drafts.test.ts.
  assert.match(launcher, /requestedTemplateValues/);
  assert.match(launcher, /foreach \(string templateType in templateTypes\)/);
  assert.match(
    readFileSync(
      new URL('../portable-launcher/OutlookMessageHighlight.cs', import.meta.url),
      'utf8'
    ),
    /IMPORTANT — REQUIRED FILE NAMES/
  );
});

test('User Agreement and 8140 notification templates are launcher-attached and excluded from Sync', () => {
  // Creating the Template folder and leaving it out of Sync are run in tests/page-sync-normalization.test.ts.
  // The Notices window's template attachments and draft requests are run in tests/message-automation.test.ts.
  assert.match(launcher, /StageOutlookTemplateAttachment/);
  assert.match(launcher, /temporaryAttachmentPath = templateLookup\.GetAwaiter\(\)\.GetResult\(\)/);
  assert.match(launcher, /outlookThread\.SetApartmentState\(ApartmentState\.STA\)/);
  assert.match(launcher, /Interlocked\.CompareExchange\(ref outlookDraftActive/);
  assert.match(launcher, /templateLookup\.Wait\(TimeSpan\.FromMinutes\(5\)\)/);
  codeMatch(page, /isPortableRoot\(h\)\?portableNetworkWriteTimeoutMs:120000/);
  codeDoesNotMatch(
    page,
    /Saving the paperwork notification history exceeded the two-minute safety limit/
  );
  assert.match(launcher, /OutlookHtmlWithSignature\(htmlBody, signatureHtml\)/);
  assert.match(launcher, /OUTLOOK DRAFT DISPLAYED/);
  assert.match(launcher, /OUTLOOK DRAFT FAILED/);
  assert.match(launcher, /background-color:#fff200/);
  assert.match(launcher, /cyber-awareness-challenge/);
  assert.match(launcher, /cdse\.edu\/Training\/eLearning\/DS-IA112/);
});

test('Manage Systems supports verified editing and recoverable deletion', () => {
  // Editing a system is run in tests/system-record-session.test.ts.
  assert.match(page, /async function deleteInformationSystem/);
  assert.match(page, /DELETE SYSTEM REGISTRATION/);
  // Delete System and its recoverable-deletion confirmation are checked in tests/systems-modal.test.ts.
  assert.match(launcher, /action == "forget"/);
});
