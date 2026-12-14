import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { formatDeleteUserCompletionAudit } from '../app/application/user-deletion-service.ts';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

const page = readPageSource();
const picker = readFileSync(
  new URL('../app/components/EvidenceFilePicker.tsx', import.meta.url),
  'utf8'
);
const launcher = readFileSync(new URL('../portable-launcher/Program.cs', import.meta.url), 'utf8');
const storage = readFileSync(
  new URL('../portable-launcher/PortableWorkspaceStatus.cs', import.meta.url),
  'utf8'
);
const evidenceExistence = readFileSync(
  new URL('../app/infrastructure/evidence-existence.ts', import.meta.url),
  'utf8'
);
const userModal = page.slice(
  page.indexOf('function UserModal('),
  page.indexOf('function MessageAutomation(')
);
const deleteArchiveFlow = page.slice(
  page.indexOf('async function archiveAllUserEvidence('),
  page.indexOf('function archivedCollisionNameMatches(')
);

test('shared evidence picker supports drag and drop plus File Explorer', () => {
  assert.match(picker, /onDrop=\{drop\}/);
  assert.match(picker, /event\.dataTransfer\.files\?\.\[0\]/);
  assert.match(picker, /input\.current\?\.click\(\)/);
  assert.match(picker, /accept=\{evidenceAccept\}/);
  // Only a required upload is badged; "Optional" next to a Missing requirement read as "not needed".
  codeMatch(picker, /\(file\|\|required\)&&\(/);
  codeMatch(picker, /\{file\?\(unreadable\?"Can't Read":'Ready'\):'Required'\}/);
  codeDoesNotMatch(picker, /'Optional'/);
  // Read-only and archived records show no upload box at all.
  codeMatch(picker, /if\(disabled\)return null;/);
});

// Choosing, validating, and storing a replacement file or an updated SAAR in the User Record window, and the override
// giving way to an updated SAAR, are checked by rendering the window in tests/user-modal.test.ts.
test('existing-user evidence replacement marks what reactivation needs and what a role change leaves Missing', () => {
  codeMatch(userModal, /required=\{reactivating&&!accessOverride\}/);
  assert.match(userModal, /Will Remain Missing After the Role Change/);
  assert.match(
    userModal,
    /newest dated disabled SAAR will be restored from the permanent SAAR Archive/
  );
});

test('manual evidence selection reports an unexpected validation failure plainly', () => {
  assert.match(page, /async function validateManualEvidenceSelection/);
  assert.match(userModal, /Document Renamer could not validate this upload/);
});

// Delete-user progress naming only the user's files is covered by delete-user-archive.test.ts.

test('delete-user archival tolerates evidence that was already moved or is missing', () => {
  assert.match(
    deleteArchiveFlow,
    /!insideArchiveTree\(item\.path\)/,
    'Scanned Archive and Superseded files must not be queued for another move.'
  );
  codeMatch(
    deleteArchiveFlow,
    /insideArchiveTree\(located\.path\).*verifyArchivedEvidenceExists\(located\.path,loadPortableExistence,portableExistenceChecks\)/,
    'A recorded artifact in permanent Archive storage must be verified without being queued for another move.'
  );
  assert.match(
    deleteArchiveFlow,
    /evidence-exists\?path=/,
    'Portable deletion should use the metadata-only path existence check rather than downloading evidence.'
  );
  assert.match(
    evidenceExistence,
    /The archived evidence file no longer exists/,
    'An absent archived file must be classified through the missing-evidence path.'
  );
  assert.match(
    launcher,
    /action == "evidence-exists" && parts\[0\] == "GET"/,
    'The launcher must expose the metadata-only existence endpoint.'
  );
  assert.match(
    storage,
    /public string EvidenceExists\(string systemId, string relative\)[\s\S]*?new FileInfo\(path\)[\s\S]*?\{ "exists", true \}/,
    'The existence endpoint must inspect metadata without reading the evidence contents.'
  );
  const deleteFlow = page.slice(
    page.indexOf('async function deleteUserRecord('),
    page.indexOf('async function openEvidenceLocation(')
  );
  const commit = readFileSync(
    new URL('../app/application/pending-evidence-commit.ts', import.meta.url),
    'utf8'
  );
  codeMatch(
    commit,
    /if\(result\.blockingErrors\.length\)retained\.push\(move\)/,
    'Only non-missing archive failures keep a deleted user’s archive request for the next commit.'
  );
  assert.match(
    deleteFlow,
    /newPendingEvidenceMove\('archive-deleted-user'/,
    'Deleting a user queues its file archive for Session Commit.'
  );
  codeDoesNotMatch(
    deleteFlow,
    /archiveAllUserEvidence\(/,
    'Deleting a user must not scan or move files before the record is removed.'
  );
  codeMatch(
    deleteFlow,
    /users\.filter\(item=>item\.id!==user\.id\)/,
    'The user record is removed right away.'
  );
  assert.match(
    deleteFlow,
    /formatDeleteUserCompletionAudit/,
    'The completed deletion must write the structured audit summary.'
  );
  assert.match(
    formatDeleteUserCompletionAudit({
      last: 'User',
      first: 'Test',
      justification: 'Duplicate record',
      moved: [],
      missingErrors: [],
      queued: 2
    }),
    /2 associated evidence records and any other active files for this user queued for the organization Archive at the next Session Commit/
  );
  const audit = formatDeleteUserCompletionAudit({
    last: 'User',
    first: 'Test',
    justification: 'Duplicate record',
    moved: [],
    missingErrors: ['missing.pdf.zip: The archived evidence file no longer exists.']
  });
  assert.match(audit, /1 already-missing evidence reference was logged without blocking deletion/);
  assert.match(
    audit,
    /missing evidence missing\.pdf\.zip: The archived evidence file no longer exists\./,
    'The deletion audit must retain the missing filename and reason for later review.'
  );
});
