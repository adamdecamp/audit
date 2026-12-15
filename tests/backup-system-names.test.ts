import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';
import { browserSupportDirectory } from '../app/services/storage-session.ts';
import { listRestoreCandidates, writeVersionedBackup } from '../app/services/system-storage.ts';
import { applicationVersion } from '../app/lib/version.ts';
import { currentManifestVersion } from '../app/application/data-migrations.ts';

// Early versions shipped sample systems, and loading used to delete any system whose id or name matched them. That
// cleanup is gone: every system loads, whatever it is called.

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

test('systems with the old sample ids and names load like any other', async () => {
  for (const system of [
    { id: 'system-2', name: 'Atlas Operations Network' },
    { id: 'sentinel', name: 'Sentinel Records Environment' },
    { id: 'legacy', name: 'Legacy Personnel Portal' }
  ]) {
    const root = await backupFolder(system),
      [item] = await listRestoreCandidates(root, system.id);
    assert.equal(item?.valid, true, system.name);
    assert.equal(item?.systemName, system.name);
  }
});
