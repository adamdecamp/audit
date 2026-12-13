import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDirectory, asDirectoryHandle, filePaths } from './memory-directory.ts';
import { sha256Hex } from '../app/application/backup-utils.ts';
import { csvRows } from '../app/application/csv-utils.ts';
import { SystemCommitPayloadCache } from '../app/application/system-commit-service.ts';
import { SaveGenerations } from '../app/application/sync-review-guard.ts';
import { type SystemRecord, type UserRecord } from '../app/domain/tracker-models.ts';
import { type WorkspacePublicationContext } from '../app/services/workspace-publication.ts';

// Saving the database of a browser-mapped system, run through the page's publication service with a stub page
// context and an in-memory system folder. The page's own commit-payload cache, hashing and CSV builder are used.

// Storage writes renew the browser session lease, which reads its session id from the window.
(globalThis as { window?: unknown }).window = { __trackerSessionId: 'test-session' };
const { systemRoots } = await import('../app/services/storage-session.ts');
const { readManifest } = await import('../app/services/system-storage.ts');
const { createWorkspacePublication } = await import('../app/services/workspace-publication.ts');

const atlas: SystemRecord = {
  id: 'system-1',
  name: 'Atlas',
  type: 'GSS',
  organization: 'LM',
  archived: false
};

const jacob: UserRecord = {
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
  artifacts: []
};

function publication() {
  const root = new MemoryDirectory('SYSTEM'),
    cache = new SystemCommitPayloadCache(),
    saveGenerations = new SaveGenerations(),
    health: { status: string; message?: string }[] = [],
    built = { payloads: 0 };
  systemRoots().clear();
  systemRoots().set('system-1', asDirectoryHandle(root));
  const context: Partial<WorkspacePublicationContext> = {
    systems: [atlas],
    users: [jacob],
    recognitionAliases: [],
    storageHealth: {},
    saveGenerations,
    committedStateHashes: { current: new Map() },
    updateHealth: (_systemId, value) => {
      health.push({ status: value.status ?? '', message: value.message });
    },
    systemCommitPayload: (systems, users, systemId, aliases) => (
      built.payloads++,
      cache.get(systems, users, systemId, { hashState: sha256Hex, buildCsv: csvRows }, aliases)
    ),
    systemCommitState: (systems, users, systemId, aliases) =>
      cache.getState(systems, users, systemId, { hashState: sha256Hex, buildCsv: csvRows }, aliases)
  };
  const service = createWorkspacePublication(context as WorkspacePublicationContext);
  return { root, service, saveGenerations, health, built };
}

test('a save writes the database, its SHA-256 sidecar, the daily CSV and a verified backup', async () => {
  const { root, service } = publication();
  const result = await service.writeSystemManifest(asDirectoryHandle(root), 'system-1');
  assert.equal(result.unchanged, false);
  const files = filePaths(root);
  for (const expected of [
    'System/information-system-user-tracker.json',
    'System/information-system-user-tracker.json.sha256'
  ])
    assert.ok(files.includes(expected), expected);
  assert.ok(files.some(path => /^System\/backup\/user-tracker-\d{4}-\d{2}-\d{2}\.csv$/.test(path)));
  assert.ok(files.some(path => /^System\/backup\/user-tracker-.*\.json\.gz$/.test(path)));
});

test('a saved database reads back through its integrity check', async () => {
  const { root, service } = publication();
  await service.writeSystemManifest(asDirectoryHandle(root), 'system-1');
  const manifest = await readManifest(asDirectoryHandle(root));
  assert.deepEqual(
    manifest?.users.map(user => user.id),
    ['user-1']
  );
});

test('saving the same state again writes nothing and does not advance the save generation', async () => {
  const { root, service, saveGenerations, health, built } = publication();
  await service.writeSystemManifest(asDirectoryHandle(root), 'system-1');
  const generation = saveGenerations.current('system-1'),
    files = filePaths(root),
    payloads = built.payloads;
  const again = await service.writeSystemManifest(asDirectoryHandle(root), 'system-1');
  assert.equal(again.unchanged, true);
  assert.equal(built.payloads, payloads, 'an unchanged save builds no database or CSV');
  assert.equal(saveGenerations.current('system-1'), generation);
  assert.deepEqual(filePaths(root), files);
  assert.equal(
    health.at(-1)?.message,
    'Database is unchanged; the verified shared copy and backup remain current.'
  );
});

test('a changed state is written and advances the save generation', async () => {
  const { root, service, saveGenerations } = publication();
  await service.writeSystemManifest(asDirectoryHandle(root), 'system-1');
  const generation = saveGenerations.current('system-1');
  const changed = await service.writeSystemManifest(
    asDirectoryHandle(root),
    'system-1',
    [atlas],
    [{ ...jacob, middle: 'Q' }]
  );
  assert.equal(changed.unchanged, false);
  assert.equal(saveGenerations.current('system-1'), generation + 1);
  assert.equal((await readManifest(asDirectoryHandle(root)))?.users[0].middle, 'Q');
});
