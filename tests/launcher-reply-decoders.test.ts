import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RuntimeDecodeError } from '../app/infrastructure/runtime-decoders.ts';
import {
  decodeActiveEvidenceRecoveryResponse,
  decodeAuditViewResponse,
  decodeBackupList,
  decodeErrorReportResponse,
  decodeEvidenceLocationsResponse,
  decodeRestoreDrillResponse,
  decodeReworkRetentionResponse,
  decodeSessionUserResponse,
  decodeShutdownControlResponse,
  decodeStateCommitResponse,
  decodeStoredReportResponse,
  decodeSyncPipelineResponse,
  decodeUnarchiveSelectionResponse
} from '../app/infrastructure/portable-contracts.ts';

const hash = 'b'.repeat(64),
  iso = '2026-12-15T17:04:05.1234567Z';

// Each payload below has the shape the launcher's C# serializer writes for that route.
test('launcher replies decode in the shape the launcher writes them', () => {
  assert.deepEqual(decodeStoredReportResponse({ filename: 'r.pdf', saved: iso, sha256: hash }), {
    filename: 'r.pdf',
    saved: iso,
    sha256: hash
  });
  const locations = decodeEvidenceLocationsResponse({
    items: [
      { name: 'a.pdf', path: 'Organizations/X/a.pdf', recorded: true },
      { name: 'b.pdf', path: 'Organizations/X/b.pdf', size: 12, lastModifiedUnixMs: -5 },
      {
        name: 'c.pdf',
        path: 'Organizations/X/c.pdf',
        error: 'File metadata could not be read after network-aware retries: Access denied.'
      }
    ],
    skippedZips: 1,
    skippedArchives: 0
  });
  assert.equal(locations.items.length, 3);
  assert.equal(locations.items[1]?.lastModifiedUnixMs, -5);
  assert.deepEqual(
    decodeBackupList([
      { filename: 'a.json', created: iso, systemName: 'Ops', userCount: 3, valid: true },
      { filename: 'b.json', valid: false, error: 'The snapshot hash does not match.' }
    ]).map(entry => entry.valid),
    [true, false]
  );
  assert.deepEqual(decodeUnarchiveSelectionResponse({ cancelled: true, items: [] }), {
    cancelled: true,
    items: []
  });
  assert.equal(
    decodeUnarchiveSelectionResponse({
      cancelled: false,
      items: [{ path: 'Archive/a.zip', filename: 'a.zip', folder: 'Archive', size: 10 }]
    }).items?.[0]?.size,
    10
  );
  // A Windows account with no registered operator name sends null for fullName.
  assert.deepEqual(
    decodeSessionUserResponse({
      user: 'DOMAIN\\op',
      fullName: null,
      actor: 'x',
      profileRequired: true
    }),
    { user: 'DOMAIN\\op', fullName: undefined }
  );
  assert.deepEqual(
    decodeShutdownControlResponse({
      shutdownRequested: false,
      reason: '',
      backupClean: true,
      activeStorageRequests: 0
    }),
    { shutdownRequested: false, reason: '' }
  );
  assert.deepEqual(
    decodeStateCommitResponse({
      saved: iso,
      backup: iso,
      snapshotCreated: false,
      unchanged: true,
      stateHash: hash
    }),
    { saved: iso, backup: iso, unchanged: true }
  );
  assert.equal(
    decodeRestoreDrillResponse({
      healthy: true,
      filename: 'a.json',
      created: iso,
      systemName: 'Ops',
      userCount: 2,
      contentHash: hash,
      testedAtUtc: iso,
      nonDestructive: true
    }).userCount,
    2
  );
  assert.deepEqual(
    decodeErrorReportResponse({ saved: 'System/Error Reports/e.txt', localFallback: false }),
    { saved: 'System/Error Reports/e.txt' }
  );
});

test('launcher replies with the wrong shape are refused with the route named', () => {
  const refused = (decode: () => unknown, context: string) =>
    assert.throws(
      decode,
      (error: unknown) => error instanceof RuntimeDecodeError && error.message.includes(context)
    );
  refused(() => decodeStoredReportResponse({ filename: 'r.pdf', saved: iso }), 'Report storage');
  refused(() => decodeEvidenceLocationsResponse({}), 'Evidence location listing');
  refused(
    () => decodeEvidenceLocationsResponse({ items: [{ name: 'a', path: 'a', size: -1 }] }),
    'Evidence location listing'
  );
  refused(() => decodeBackupList({ filename: 'a' }), 'Backup listing');
  refused(() => decodeUnarchiveSelectionResponse({ items: 'x' }), 'Unarchive selection');
  refused(() => decodeSessionUserResponse({ user: 'a\u0000b' }), 'Windows session user');
  refused(() => decodeShutdownControlResponse({ shutdownRequested: 'yes' }), 'Launcher shutdown');
  refused(() => decodeStateCommitResponse({ unchanged: true }), 'Database save');
  refused(
    () =>
      decodeRestoreDrillResponse({
        healthy: true,
        filename: 'a.json',
        created: iso,
        systemName: 'Ops',
        userCount: 2,
        contentHash: hash,
        testedAtUtc: iso,
        nonDestructive: false
      }),
    'Restore drill'
  );
  refused(() => decodeErrorReportResponse([]), 'Error report');
});

// Real replies from the C# launcher, captured by running its storage tests under mono.
const captured = JSON.parse(
  readFileSync(new URL('fixtures/launcher-replies.json', import.meta.url), 'utf8')
) as Record<string, unknown[]>;

test('nested launcher replies captured from the launcher decode', () => {
  const decoders = {
    'audit-view': decodeAuditViewResponse,
    'restore-active': decodeActiveEvidenceRecoveryResponse,
    'rework-retention': decodeReworkRetentionResponse,
    'sync-pipeline': decodeSyncPipelineResponse
  };
  for (const [route, decode] of Object.entries(decoders)) {
    const replies = captured[route] ?? [];
    assert.ok(replies.length > 0, route);
    for (const reply of replies) decode(reply, '$');
  }
  const [withEntries, emptyLog] = (captured['audit-view'] ?? []).map(reply =>
    decodeAuditViewResponse(reply, '$')
  );
  assert.equal(withEntries?.recent[0]?.version, 1);
  assert.equal(emptyLog?.firstTimestamp, undefined, 'an empty log sends null timestamps');
  const failed = (captured['restore-active'] ?? [])
    .map(reply => decodeActiveEvidenceRecoveryResponse(reply, '$'))
    .flatMap(reply => reply.errors);
  assert.ok(
    failed.some(error => error.userId === ''),
    'a missing user id comes back empty'
  );
});

test('nested launcher replies with the wrong shape are refused', () => {
  const [retention] = captured['rework-retention'] ?? [],
    [audit] = captured['audit-view'] ?? [];
  assert.throws(
    () => decodeReworkRetentionResponse({ ...(retention as object), moved: 'none' }, '$'),
    /Rework retention returned invalid data at \$\.moved/
  );
  assert.throws(
    () => decodeSyncPipelineResponse({ retention }, '$'),
    /Sync pipeline returned invalid data at \$\.scan/
  );
  assert.throws(
    () => decodeAuditViewResponse({ ...(audit as object), recent: [{ version: 2 }] }, '$'),
    /Audit log view returned invalid data at \$\.recent\[0\]\.version/
  );
  assert.throws(
    () => decodeActiveEvidenceRecoveryResponse({ restored: [], errors: [] }, '$'),
    /Archive recovery returned invalid data at \$\.checked/
  );
});
