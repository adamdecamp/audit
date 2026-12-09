import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';
import { sha256Hex } from '../app/application/backup-utils.ts';
import { manifestChecksumFilename, manifestFilename } from '../app/services/storage-session.ts';
import { readManifest, writeTextFile } from '../app/services/system-storage.ts';

// The live JSON database in a browser-mapped folder is checked against its SHA-256 sidecar whenever it is read.
// These tests read a database from an in-memory system folder.

const manifestText = JSON.stringify({
  version: 1,
  systems: [{ id: 'system-1', name: 'Alpha', type: 'GSS', organization: 'LM', archived: false }],
  users: []
});

async function systemFolder(text: string, checksumOf?: string) {
  const root = new MemoryDirectory('SYSTEM'),
    operational = asDirectoryHandle(await root.getDirectoryHandle('System', { create: true }));
  await writeTextFile(operational, manifestFilename, text);
  if (checksumOf !== undefined)
    await writeTextFile(
      operational,
      manifestChecksumFilename,
      `${await sha256Hex(checksumOf)}  ${manifestFilename}\n`
    );
  return asDirectoryHandle(root);
}

test('a live database that matches its SHA-256 sidecar is read', async () => {
  const manifest = await readManifest(await systemFolder(manifestText, manifestText));
  assert.deepEqual(
    manifest?.systems.map(system => system.name),
    ['Alpha']
  );
});

test('a live database changed outside the app fails its SHA-256 check and is not read', async () => {
  const tampered = manifestText.replace('Alpha', 'Bravo');
  await assert.rejects(
    readManifest(await systemFolder(tampered, manifestText)),
    /The live database failed its SHA-256 integrity check/
  );
});

test('a live database from before the sidecar existed is still read', async () => {
  const manifest = await readManifest(await systemFolder(manifestText));
  assert.deepEqual(
    manifest?.systems.map(system => system.id),
    ['system-1']
  );
});
