import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';
import { retiredDemoSystemMessage } from '../app/application/manifest-service.ts';
import { browserSupportDirectory } from '../app/services/storage-session.ts';
import { listRestoreCandidates, writeVersionedBackup } from '../app/services/system-storage.ts';
import { applicationVersion } from '../app/lib/version.ts';
import { currentManifestVersion } from '../app/application/data-migrations.ts';

// stripDemoData drops a system whose id or name matches the retired demonstration data. A single-system backup of
// such a system then has nothing left to list, and the backup list says so instead of showing a raw TypeError.

function database(system: { id: string; name: string }) {
  return {
    version: currentManifestVersion,
    updated: new Date().toISOString(),
    minimumApplicationVersion: applicationVersion,
    lastWriterVersion: applicationVersion,
    systems: [{ ...system, type: 'GSS', organization: 'LM', archived: false }],
    users: [],
    recognitionAliases: []
  };
}

async function backupFolder(system: { id: string; name: string }) {
  const root = asDirectoryHandle(new MemoryDirectory('SYSTEM'));
  await writeVersionedBackup(await browserSupportDirectory(root, 'backup'), database(system));
  return root;
}

test('a backup of an ordinary system is listed as valid', async () => {
  const root = await backupFolder({ id: 'system-1', name: 'Alpha' }),
    [item] = await listRestoreCandidates(root, 'system-1');
  assert.equal(item?.valid, true);
  assert.equal(item?.systemName, 'Alpha');
});

test('a backup holding only a system named like the retired demo data is listed with a clear reason', async () => {
  const root = await backupFolder({ id: 'system-2', name: 'Atlas Operations Network' }),
    [item] = await listRestoreCandidates(root, 'system-2');
  assert.equal(item?.valid, false);
  assert.equal(item?.error, retiredDemoSystemMessage);
});
