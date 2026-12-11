import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryDirectory,
  asDirectoryHandle,
  filePaths,
  memoryFolderWith
} from './memory-directory.ts';

// The folders the app sets up in a browser-mapped system folder: a new organization's document folders, and the
// System folder its operational files move into from older layouts.

(globalThis as { window?: unknown }).window = {
  __trackerSessionId: 'test-session',
  setInterval,
  clearInterval
};
const storage = await import('../app/services/storage-session.ts');
const { syncIndexFilename, syncIndexChecksumFilename } = await import('../app/lib/sync-utils.ts');
const { createOrganizationFolder } = await import('../app/services/evidence-storage.ts');

test('a new organization gets a folder for each evidence type and its Complete folder', async () => {
  const root = new MemoryDirectory('ATLAS');
  assert.equal(await createOrganizationFolder(asDirectoryHandle(root), ' NAVSEA '), 'NAVSEA');
  const organization = (root.children.get('Organizations') as MemoryDirectory).children.get(
    'NAVSEA'
  ) as MemoryDirectory;
  assert.deepEqual([...organization.children.keys()].sort(), [
    'NAVSEA 8140 Certification Memo',
    'NAVSEA Complete',
    'NAVSEA DTA Training',
    'NAVSEA DoD Cyber Cert',
    'NAVSEA Privileged User Training',
    'NAVSEA SAAR',
    'NAVSEA User Agreement'
  ]);
});

test('operational files left at the top of an older folder move into System', async () => {
  const names = [
      storage.manifestFilename,
      storage.manifestChecksumFilename,
      syncIndexFilename,
      syncIndexChecksumFilename,
      storage.renamerQueueFilename
    ],
    root = await memoryFolderWith(Object.fromEntries(names.map(name => [name, `old ${name}`])));
  const system = await storage.browserOperationalDirectory(asDirectoryHandle(root));
  assert.equal((system as unknown as MemoryDirectory).name, 'System');
  assert.deepEqual(
    filePaths(root),
    names.map(name => `System/${name}`).sort(),
    'nothing is left at the top of the folder'
  );
  const moved = root.at(`System/${syncIndexFilename}`) as unknown as { text: () => string };
  assert.equal(moved.text(), `old ${syncIndexFilename}`);
});

test('a custom type’s folder is recognized only by its exact name, so a short name never claims an organization', async () => {
  const { organizationArtifactDirectory } = await import('../app/services/system-storage.ts');
  const { registerCustomEvidenceTypes } = await import('../app/lib/filename-utils.ts');
  registerCustomEvidenceTypes([{ name: 'Ops', code: 'Ops_Brief' }]);
  try {
    assert.equal(organizationArtifactDirectory('LM Ops', 'LM'), true);
    assert.equal(organizationArtifactDirectory('Ops'), true);
    assert.equal(
      organizationArtifactDirectory('North Ops'),
      false,
      'an organization whose name ends in the type’s name is not its folder'
    );
    assert.equal(organizationArtifactDirectory('North Ops', 'LM'), false);
    // A built-in type's folder is recognized under any organization prefix.
    assert.equal(organizationArtifactDirectory('North SAAR'), true);
  } finally {
    registerCustomEvidenceTypes([]);
  }
});
