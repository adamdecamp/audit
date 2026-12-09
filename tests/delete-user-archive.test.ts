import test from 'node:test';
import assert from 'node:assert/strict';
import { asDirectoryHandle, filePaths, memoryFolderWith } from './memory-directory.ts';
import { type UserRecord } from '../app/domain/tracker-models.ts';

// Deleting a user archives that user's evidence and nothing else. These tests run the archive step against an
// in-memory system folder, scanning it the way a browser-mapped folder is scanned.

// Storage writes renew the browser session lease, which reads its session id from the window.
(globalThis as { window?: unknown }).window = { __trackerSessionId: 'test-session' };
const { archiveAllUserEvidence, refreshEvidenceLocations } =
  await import('../app/services/evidence-storage.ts');

const cyberCert =
    'Organizations/LM/LM DoD Cyber Cert/Brown_Jacob_(LM)_DoD_Cyber_Cert_26AUG2026.pdf.zip',
  saar = 'Organizations/LM/LM SAAR/Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf.zip',
  archivedSaar =
    'Organizations/LM/LM Archive/LM SAAR Archive/Brown_Jacob_(LM)_GEN_SAAR_01JAN2025.pdf.zip',
  otherUsersSaar = 'Organizations/LM/LM SAAR/Smith_Ann_(LM)_GEN_SAAR_26AUG2026.pdf.zip',
  missingAgreement =
    'Organizations/LM/LM User Agreement/Brown_Jacob_(LM)_User_Agreement_26AUG2026.pdf.zip';

const user = (overrides: Partial<UserRecord> = {}): UserRecord => ({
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
  artifacts: [],
  ...overrides
});

const artifact = (kind: string, path: string) => ({
  kind,
  filename: path.split('/').at(-1)!,
  path
});

async function deleteJacob() {
  const root = await memoryFolderWith(
      Object.fromEntries([cyberCert, saar, archivedSaar, otherUsersSaar].map(path => [path, path]))
    ),
    jacob = user({
      artifacts: [
        artifact('SAAR', saar),
        artifact('SAAR', archivedSaar),
        artifact('User Agreement', missingAgreement)
      ]
    }),
    ann = user({ id: 'user-2', last: 'Smith', first: 'Ann', email: 'ann.smith@example.com' }),
    progress: (string | undefined)[] = [];
  const result = await archiveAllUserEvidence(
    asDirectoryHandle(root),
    jacob,
    [jacob, ann],
    (directory, onProgress) =>
      refreshEvidenceLocations(directory, onProgress, undefined, undefined, true),
    (_processed, _total, filename) => progress.push(filename)
  );
  return { root, result, progress };
}

test('deleting a user archives that user’s active evidence, found by scan or by record', async () => {
  const { result } = await deleteJacob();
  assert.deepEqual(result.moved.map(move => move.source).sort(), [cyberCert, saar].sort());
});

test('deleting a user leaves other users’ evidence and already-archived files in place', async () => {
  const { root } = await deleteJacob();
  const files = filePaths(root);
  assert.ok(files.includes(otherUsersSaar));
  assert.ok(files.includes(archivedSaar));
  assert.ok(!files.includes(cyberCert));
  assert.ok(!files.includes(saar));
});

test('archive progress names only the deleted user’s files', async () => {
  const { progress } = await deleteJacob();
  assert.deepEqual(
    progress.filter(Boolean).sort(),
    [cyberCert, saar].map(path => path.split('/').at(-1)).sort()
  );
});

test('recorded evidence that is already missing is reported apart from real archive failures', async () => {
  const { result } = await deleteJacob();
  assert.equal(result.missingErrors.length, 1);
  assert.match(result.missingErrors[0], /^Brown_Jacob_\(LM\)_User_Agreement_26AUG2026\.pdf\.zip: /);
  assert.deepEqual(result.blockingErrors, []);
});
