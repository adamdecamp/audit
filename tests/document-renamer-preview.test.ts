import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch, codeMatchText, codeIndex } from './code-match.ts';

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
const statusUtils = readFileSync(
  new URL('../app/application/user-status-utils.ts', import.meta.url),
  'utf8'
);
const csvUtils = readFileSync(new URL('../app/application/csv-utils.ts', import.meta.url), 'utf8');
const previewWindow = readFileSync(
  new URL('../app/application/pdf-preview-window.ts', import.meta.url),
  'utf8'
);

test('Document Renamer preview reserves a full browser window before asynchronous PDF validation', () => {
  codeMatch(
    previewWindow,
    /function reservePdfPreviewWindow\(filename:string\)\{const target=window\.open\('about:blank','_blank'\)/
  );
  codeMatch(
    page,
    /async function showPreview\(item:RenamerItem\)\{const sequence=\+\+previewSequence\.current,target=reservePdfPreviewWindow\(item\.filename\)/
  );
  codeMatch(page, /target&&openPdfInReservedWindow\(target,url\)/);
  codeMatch(
    page,
    /async function showCollisionPreview\(item:ScannedEvidence\)[\s\S]*?target=reservePdfPreviewWindow\(item\.filename\)/
  );
});

test('Document Renamer keeps a full-window in-app fallback when popups are blocked', () => {
  codeMatch(
    page,
    /if\(!target\)setPreview\(\{loading:true,filename:item\.filename,path:item\.path\}\)/
  );
  codeMatch(page, /import \{AccessibleModal\} from '\.\/components\/AccessibleModal\.tsx'/);
  codeMatch(page, /<AccessibleModal label=\{`\$\{preview\.filename\} Preview`\}/);
  codeMatch(
    page,
    /backdropClassName="renamer-preview-overlay" contentClassName="renamer-preview-dialog"/
  );
  assert.match(page, /src=\{`\$\{preview\.url\}#zoom=page-width`\}/);
  assert.match(
    styles,
    /\.renamer-preview-overlay\{position:fixed!important;inset:0!important;z-index:60;/
  );
  assert.match(
    styles,
    /\.renamer-preview-dialog\{position:fixed;inset:0;display:flex;flex-direction:column;width:100vw;max-width:none;height:100vh;height:100dvh/
  );
});

test('Document Renamer preview reports loading failures and exposes full-size access', () => {
  assert.match(page, /Preview Unavailable:/);
  assert.match(page, /Open Full-Size PDF/);
  assert.match(page, /Download Validated PDF Copy/);
});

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
  codeMatch(saarPreparation, /legacyImport\?/);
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
  codeMatch(page, /const status=statusFor\(u,kind,directoryAsOf\)/);
  codeMatch(page, /<Status kind=\{kind\} value=\{status\}/);
  codeMatch(csvUtils, /const status=directoryStatusFor\(user,kind,asOf\)/);
  codeDoesNotMatch(page, /u\.disabled\?'':statusFor\(u,k\)/);
  codeDoesNotMatch(page, /status not applicable/);
  codeMatch(page, /exception=u\.disabled\?undefined:exceptionFor\(u,kind,directoryAsOf\)/);
  codeMatch(
    readFileSync(new URL('../app/application/pending-evidence-commit.ts', import.meta.url), 'utf8'),
    /artifacts\.push\(\{\.\.\.artifact,filename:basename\(destination\),path:destination\}\)/,
    'a disabled user keeps references to the archived copies'
  );
  codeMatch(statusUtils, /kind!=='SAAR'\|\|user\.disabled\|\|!disabledSaarFilename/);
  codeDoesNotMatch(page, /recoverDisabledEvidenceStatus\(/);
  codeDoesNotMatch(page, /archive-locations\?organization=/);
  codeDoesNotMatch(page, /artifacts:user\.artifacts\.filter\(artifact=>!disabledSaarFilename/);
  codeDoesNotMatch(page, /if\(u\.disabled\)continue/);
  codeMatch(page, /if\(u\.disabled&&kind==='SAAR'\)continue/);
  codeMatch(page, /reactivationSaarEligibility\(existing,filename\)/);
  assert.match(page, /Reactivation Approval Required/);
  assert.match(page, /Approve Reactivation/);
  codeMatch(
    page,
    /pending\.candidates\.filter\(candidate=>!reactivationCandidateIdSet\.has\(candidate\.id\)\)/
  );
  assert.match(page, /successfulReactivationIds/);
});

test('DTA Training is an annual DTA requirement throughout the directory workflow', () => {
  codeMatch(page, /\['DTA Training','DTA Training'\]/);
  codeMatch(statusUtils, /requiredKinds=\(user:UserRecord\)=>requiredKindsForUser\(user\)/);
  codeMatch(page, /visible\.some\(u=>requirementAppliesToUser\(u,kind\)\)/);
  assert.match(page, /status not-applicable">N\/A/);
  codeMatch(
    statusUtils,
    /return date\?evidenceStatusAt\(kind,date,asOf,zoneFor\(user\),policyOf\(user\)\):'Missing'/
  );
  codeMatch(page, /\['8140 Cert Memo','Privileged User Training Cert','DTA Training'\]/);
});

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
  assert.match(page, /ensureBrowserOrganizationDocumentFolders/);
});

test('browser operational JSON is stored beneath System', () => {
  codeMatch(page, /const browserOperationalFilenames=/);
  assert.match(page, /async function browserOperationalDirectory/);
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
  codeMatch(
    page,
    /\$\{modeLabel\}: \$\{scanResult\.scanned\} discovered in \$\{scopeLabel\} in \$\{\(scanDurationMs\/1000\)\.toFixed\(1\)\} seconds; \$\{scanResult\.unchanged\}/
  );
  assert.match(page, /Daily Archive preflight already completed;/);
});

test('dashboard reports user-level compliance and age never removes overdue evidence', () => {
  assert.match(page, /Compliant Users/);
  assert.match(page, /Non-Compliant Users/);
  codeDoesNotMatch(page, /Current Records/);
  codeMatch(
    readFileSync(new URL('../app/application/dashboard-stats.ts', import.meta.url), 'utf8'),
    /if\(userIsCompliant\(user,asOf\)\)compliantUsers\+\+/
  );
  codeMatch(
    readFileSync(new URL('../app/application/user-compliance.ts', import.meta.url), 'utf8'),
    /required\.length>0&&required\.every\(kind=>statusFor\(user,kind,asOf\)==='Current'\)/
  );
  codeMatch(
    page,
    /archiveCandidates=distinctByPath\(duplicateCandidates\),reworkCandidates=distinctByPath\(correctionSources\)/
  );
  codeDoesNotMatch(page, /Recognizable filename date is more than 90 days overdue/);
});

test('Inspection Package is removed while core audit and reporting controls remain', () => {
  codeDoesNotMatch(dashboard, /Inspection Package|generateInspectionPackage|inspection-package/);
  codeMatch(dashboard, />Compliance Snapshot \(PDF\)</);
  codeMatch(dashboard, />View Audit Log</);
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

test('Reconciliation scopes findings and hashing to active evidence represented in the database', () => {
  codeMatch(
    page,
    /recordedEvidence=result\.evidence\.filter\(item=>reconciliationIncludesEvidence\(systemRecords,item\)\)/
  );
  codeMatch(
    page,
    /recordedRejected=result\.rejected\.filter\(item=>reconciliationIncludesEvidence\(systemRecords,item\)\)/
  );
  codeMatch(page, /hashTargets=recordedEvidence\.filter/);
  codeMatch(page, /Locating Recorded Evidence[\s\S]*?processed,total,undefined/);
});

test('Document Renamer automatically applies unique high-confidence names and verifies by metadata only', () => {
  codeMatch(page, /automatic\?item\.confidence==='High':item\.selected/);
  codeMatch(
    page,
    /const automatic=await renameBatch\(next,true\),verification=await discoverRenamerPdfs/
  );
  codeMatch(page, /reconcileMetadata\(automatic\.remaining,verification\)/);
  codeMatch(page, /Unique high-confidence results are renamed automatically/);
  assert.match(page, /Needs Operator Input/);
  assert.match(page, /Archive Trees Excluded/);
  assert.match(styles, /\.renamer-stats\{/);
});

test('Sync applies the shared Document Renamer analysis to changed noncanonical PDFs', () => {
  const shared =
    codeMatchText(
      page,
      /async function analyzeRenamerPdf[\s\S]*?function DocumentRenamerModal/
    )?.[0] ?? '';
  const sync =
    codeMatchText(page, /const syncRenamerCandidates=[\s\S]*?const saarReads=/)?.[0] ?? '';
  const manual =
    codeMatchText(page, /const batch=remaining\.slice[\s\S]*?saveRenamerQueue/)?.[0] ?? '';
  assert.ok(shared, 'The shared Document Renamer PDF analysis routine was not found.');
  assert.ok(sync, 'The Sync Document Renamer stage was not found.');
  codeMatch(sync, /shouldReadPdfForFilenameNormalization\(syncMode,item\.unchanged\)/);
  assert.match(sync, /documentNeedsFilenameNormalization/);
  assert.match(sync, /!insideArchiveTree\(item\.path\)/);
  codeDoesNotMatch(sync, /!item\.unchanged\|\|insideOrganizationRework\(item\.path\)/);
  codeMatch(
    sync,
    /analyzeRenamerPdf\(candidate,sourceUsers,h\.name,recognitionAliases,controller\.signal\)/
  );
  codeMatch(sync, /item\.confidence==='High'/);
  assert.match(sync, /normalizationFailures\.push/);
  assert.match(sync, /renamedDuringSync\+\+/);
  codeMatch(manual, /analyzeRenamerPdf\(candidate,users,root\.name,aliases\)/);
});

test('the manual Document Renamer button is removed while both Sync modes retain automatic normalization', () => {
  const header = readFileSync(
      new URL('../app/components/OperatorDashboardHeader.tsx', import.meta.url),
      'utf8'
    ),
    toolbarStart = codeIndex(header, '<section className="toolbar">');
  assert.ok(toolbarStart >= 0, 'the toolbar is rendered by OperatorDashboardHeader');
  const toolbar = header.slice(toolbarStart, codeIndex(header, '</section>', toolbarStart));
  assert.ok(
    toolbar.length > 500 &&
      /Information System/.test(toolbar) &&
      /User Administration/.test(toolbar) &&
      /System Tools/.test(toolbar),
    'the toolbar section was found, so the checks below are not vacuous'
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
  codeMatch(
    page,
    /onRecordNotices\(batch\.notices\.map\(notice=>notice\.user\.id\),state,selectedKind,index\+1,batches\.length\)/
  );
  assert.match(page, /Paperwork Notification History/);
  codeMatch(
    page,
    /notificationHistory=\(draft\.changes\?\?\[\]\)\.filter\(isComplianceNotificationChange\)/
  );
  codeMatch(page, /u=clearComplianceNotificationHistory\(u\)/);
});

test('individual User Record drafts include all actionable requirements and prior-contact count', () => {
  const userModal = page.slice(
    codeIndex(page, 'function UserModal('),
    codeIndex(page, 'function MessageAutomation(')
  );
  assert.match(userModal, /Previously Drafted Emails For Current Requirements/);
  assert.match(userModal, /Prepare Outlook Draft/);
  codeMatch(userModal, /notificationIssues:NotificationIssue\[\]/);
  codeMatch(
    page,
    /individualNotificationBody\(issues,attemptNumber,notificationWordingFor\(\[requirementPolicyFor\(user\.systemId\)\]\)\)/
  );
  assert.match(page, /Contact Attempt \$\{attemptNumber\}/);
  codeMatch(page, /templateTypes,auditSystemIds:\[user\.systemId\]/);
  assert.match(launcher, /requestedTemplateValues/);
  assert.match(launcher, /foreach \(string templateType in templateTypes\)/);
  assert.match(launcher, /IMPORTANT — REQUIRED FILE NAMES/);
});

test('User Agreement and 8140 notification templates are launcher-attached and excluded from Sync', () => {
  codeMatch(page, /getDirectoryHandle\('Template',\{create:true\}\)/);
  codeMatch(page, /\['system','template','error reports'/);
  codeMatch(page, /notificationTemplateFor\(state,selectedKind\)/);
  codeMatch(page, /portableRequest\(draftRoot,'outlook-draft'/);
  codeMatch(page, /templateType,auditSystemIds:systemIds/);
  codeMatch(
    page,
    /subject=outlookDraftSubject\('Action Required',systemName,wording\.labels\?\.\[selectedKind\]\?\?selectedKind,notificationStateLabel\(state,wording\.dueSoonDays\)\)/
  );
  assert.match(page, /qualificationMemoTemplatePattern/);
  assert.match(launcher, /StageOutlookTemplateAttachment/);
  assert.match(launcher, /temporaryAttachmentPath = templateLookup\.GetAwaiter\(\)\.GetResult\(\)/);
  codeMatch(page, /auditSystemIds:systemIds/);
  codeMatch(page, /disabled=\{draftBusyIndex!==null\}/);
  assert.match(page, /Each system receives its own draft with Template\//);
  assert.match(launcher, /outlookThread\.SetApartmentState\(ApartmentState\.STA\)/);
  assert.match(launcher, /Interlocked\.CompareExchange\(ref outlookDraftActive/);
  assert.match(launcher, /templateLookup\.Wait\(TimeSpan\.FromMinutes\(5\)\)/);
  assert.match(page, /A slow network share may take several minutes/);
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
  assert.match(page, /async function updateInformationSystem/);
  assert.match(page, /async function deleteInformationSystem/);
  assert.match(page, /DELETE SYSTEM REGISTRATION/);
  assert.match(page, /Delete System/);
  assert.match(
    page,
    /Shared evidence, backups, and the mapped database remain available for recovery/i
  );
  assert.match(launcher, /action == "forget"/);
});
