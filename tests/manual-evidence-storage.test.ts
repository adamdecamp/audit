import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';
import { readPortableStorageSource } from './portable-storage-source.ts';

const page = readPageSource();
const directoryHeader = readFileSync(
  new URL('../app/components/DirectoryHeader.tsx', import.meta.url),
  'utf8'
);
const launcher = readFileSync(new URL('../portable-launcher/Program.cs', import.meta.url), 'utf8');
const policy = readFileSync(
  new URL('../portable-launcher/LauncherPolicy.cs', import.meta.url),
  'utf8'
);
const storage = readPortableStorageSource();
const storageRequest = readFileSync(
  new URL('../app/infrastructure/portable-storage-request.ts', import.meta.url),
  'utf8'
);
const identityReview = readFileSync(
  new URL('../app/components/SyncIdentityReview.tsx', import.meta.url),
  'utf8'
);
const store = page.slice(
  page.indexOf('type StoredEvidenceResult'),
  page.indexOf('function ensureBrowserOrganizationDocumentFolders')
);
assert.ok(store.length > 1000, 'the manual evidence storage functions were found');

test('manual evidence storage uses bounded stages instead of one composite two-minute timer', () => {
  const artifact = store.slice(store.indexOf('async function storeEvidenceArtifact'));
  codeDoesNotMatch(artifact, /withOperationTimeout/);
  codeDoesNotMatch(artifact, /standardArtifactFile/);
  assert.match(store, /evidence-pdf\?organization=/);
  codeMatch(store, /pdfUploadBytes=new Uint8Array\(inspected\.pdfBytes\.byteLength\)/);
  codeMatch(
    storageRequest,
    /stage==='evidence'\|\|stage==='evidence-pdf'\|\|stage==='file'\?5\*60\*1000/
  );
});

test('a late portable write is reconciled from its exact path and SHA-256 receipt', () => {
  assert.match(store, /reconcilePortableEvidenceWrite/);
  assert.match(store, /reconcilePortablePdfEvidenceWrite/);
  assert.match(store, /error instanceof PortableRequestTimeoutError/);
  codeMatch(store, /if\(reconciled\)return reconciled/);
  assert.match(launcher, /action == "evidence-status" && parts\[0\] == "GET"/);
  assert.match(launcher, /action == "evidence-pdf-status" && parts\[0\] == "GET"/);
  assert.match(policy, /!String\.Equals\(action, "evidence-status", StringComparison\.Ordinal\)/);
  assert.match(storage, /public string VerifyStoredEvidence/);
  assert.match(storage, /public string VerifyStoredEvidencePdf/);
  assert.match(
    storage,
    /bool stored = String\.Equals\(actual, expected, StringComparison\.OrdinalIgnoreCase\)/
  );
});

test('portable manual PDF uploads are compressed by the Windows launcher instead of the browser', () => {
  assert.match(launcher, /action == "evidence-pdf" && parts\[0\] == "POST"/);
  assert.match(storage, /public string StoreEvidencePdf/);
  assert.match(
    storage,
    /LocalPerformanceCacheDirectory\(Root\(systemId\), "Manual Evidence Staging"\)/
  );
  assert.match(storage, /root = LocalEvidenceRoot\(systemId\)/);
  assert.match(storage, /archive\.CreateEntry\(pdfName, CompressionLevel\.Optimal\)/);
  assert.match(storage, /ValidateEvidenceZip\(output, zipName\)/);
  const portableBranch = store.slice(
    store.indexOf('if(isPortableRoot(root))'),
    store.indexOf('const compressed=alreadyCanonical')
  );
  codeDoesNotMatch(portableBranch, /zipFiles\(/);
});

test('missing supporting evidence does not change the single-SAAR storage path', () => {
  const addUser = page.slice(page.indexOf('function AddUser'), page.indexOf('function UserModal'));
  codeMatch(addUser, /const uploadedKinds=required\.filter\(kind=>!!uploads\[kind\]\)/);
  codeMatch(
    addUser,
    /for\(const kind of uploadedKinds\)artifacts\.push\(await storeEvidenceArtifact/
  );
  assert.match(addUser, /missing evidence override/);
});

test('manual disable stores a disabled-name SAAR now and archives it with the other files at Session Commit', () => {
  codeMatch(store, /disabledSaar:kind==='SAAR'&&disabledSaar/);
  codeDoesNotMatch(
    page,
    /async function storeAndArchiveDisabledSaar/,
    'the upload is no longer moved to the SAAR Archive while the operator waits'
  );
  codeMatch(
    page,
    /if\(saar\)replacements\.set\('SAAR',await storeEvidenceArtifact\(root,draft,'SAAR',saar,'Manual Update',disabling\)\)/
  );
  codeMatch(
    page,
    /moves=disabling\?\[newPendingEvidenceMove\('archive-user',draft,currentActor\(\)\)\]/
  );
  assert.match(
    page,
    /queued its evidence files for the organization Archive at the next Session Commit/
  );
});

test('manual re-enable queues the newest disabled SAAR to return to the active folder at Session Commit', () => {
  assert.match(page, /async function restoreDisabledSaarForReactivation/);
  assert.match(page, /disabledSaarFilename\(artifact\.filename\)/);
  codeMatch(
    page,
    /sort\(\(left,right\)=>parseDate\(right\.filename\)!\.getTime\(\)-parseDate\(left\.filename\)!\.getTime\(\)\)\[0\]/
  );
  codeMatch(
    page,
    /target=preserveEvidenceExtension\(located\.path,filename\)/,
    'a disabled SAAR stored as a plain PDF keeps its .pdf extension'
  );
  codeMatch(page, /relocateUserEvidenceFile\(root,located\.path,located\.ref,user,'SAAR',target\)/);
  codeMatch(page, /restoreQueued=reactivating&&!replacements\.has\('SAAR'\)/);
  codeMatch(
    page,
    /restoreQueued\?\[newPendingEvidenceMove\('restore-saar',draft,currentActor\(\)\)\]/
  );
  codeMatch(
    page,
    /restoreSaar:user=>restoreDisabledSaarForReactivation\(root,user\)/,
    'Session Commit performs the restore'
  );
  codeDoesNotMatch(
    page,
    /restoredDisabledSaar=await restoreDisabledSaarForReactivation/,
    'the restore no longer runs while the operator waits'
  );
});

test('encrypted evidence requires the complete filename gate in manual storage and Sync', () => {
  codeMatch(store, /validateReadableOrStrictEncryptedEvidence\(inspected,source\.name,sourcePath/);
  codeMatch(store, /last:user\.last,first:user\.first,organization:user\.organization,kind/);
  codeMatch(
    page,
    /const activeSaarEvidence=scanResult\.evidence\.filter\(item=>!item\.encryptedPdf/
  );
  codeMatch(page, /const emailAdmission=saarEmailAdmission\(emailResult\)/);
  codeMatch(page, /if\(!emailAdmission\.allowed\)/);
  codeMatch(page, /emailRequired:!emailAdmission\.missingOfficialEmail/);
  codeMatch(page, /missingOfficialEmail:emailAdmission\.missingOfficialEmail/);
  assert.match(identityReview, /readOnly=\{!item\.missingOfficialEmail\}/);
  assert.match(identityReview, /Official Email Missing/);
  codeMatch(
    page,
    /missingEmailUsers=newDiscoveries\.filter\(item=>!failedNewUserIds\.has\(item\.record\.id\)/
  );
  assert.match(directoryHeader, /aria-label="Official Email Filter"/);
  codeMatch(page, /emailFilter==='Official Email missing'/);
});

test('User Directory can directly isolate records with a missing SAAR', () => {
  assert.match(directoryHeader, /aria-label="SAAR Status Filter"/);
  assert.match(directoryHeader, /<option>SAAR missing<\/option>/);
  codeMatch(page, /saarFilter==='SAAR missing'\?statusFor\(u,'SAAR',asOf\)==='Missing'/);
  assert.match(page, /setSaarFilter\('All SAAR statuses'\)/);
  assert.match(page, /SAAR \$\{saarFilter\}/);
});
