// Evidence files, renaming, organizing, date normalization, collisions, compression, and flattened SAAR archiving, for both launcher and browser folders.
// Split unchanged out of evidence-storage.ts.
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { decodePathMutationResponse } from '../infrastructure/portable-contracts.ts';
import {
  evidenceMoveBatchTimeoutMs,
  evidenceMoveOutcomes,
  settleEach,
  type EvidenceMoveOutcome
} from '../application/evidence-move-batch.ts';
import { sha256Bytes } from '../application/backup-utils.ts';
import { collisionArchiveFilename } from '../lib/cleanup-utils.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { organizationCleanupDirectory } from '../application/document-renamer-utils.ts';
import { errorDetail } from '../lib/error-utils.ts';
import { inspectEvidenceBytes } from '../application/evidence-validation.ts';
import {
  artifactStorageFolder,
  organizationArtifactStorageFolder,
  preserveEvidenceExtension
} from '../lib/filename-utils.ts';
import { withOperationTimeout } from '../lib/operation-timeout.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { requiresSaarFormClassification } from '../application/workflow-utils.ts';
import type {
  ArchiveCandidate,
  CollisionCandidate,
  EvidenceHandle,
  PortableRoot,
  ScannedEvidence,
  StorageRoot,
  ZipCandidate
} from '../application/tracker-workflow-types.ts';
import { browserFileExists } from '../application/browser-rework.ts';
import { isPortableRoot, portableRequest, requireActiveLease } from './storage-session.ts';
import {
  isPortableFile,
  safeFilePart,
  scanPathKey,
  withStorageMutationTimeout
} from './system-storage.ts';
import { readSaarFormFields, readEvidencePayload } from './evidence-reading.ts';
import { archiveEvidence } from './evidence-archive.ts';

export type EvidenceRenameResult = { path: string; collisionPath?: string; ref?: EvidenceHandle };
export function applyEvidenceRename(candidate: ScannedEvidence, result: EvidenceRenameResult) {
  if (result.collisionPath) return;
  const filename = result.path.split('/').pop() ?? candidate.filename,
    ref =
      result.ref ??
      (isPortableFile(candidate.ref)
        ? { ...candidate.ref, path: result.path, name: filename }
        : candidate.ref);
  candidate.id = result.path;
  candidate.path = result.path;
  candidate.filename = filename;
  candidate.ref = ref;
}
export async function organizeEvidence(
  root: StorageRoot,
  candidate: ScannedEvidence,
  folder: string
): Promise<EvidenceRenameResult> {
  await requireActiveLease(root);
  if (isPortableRoot(root)) {
    const response = await portableRequest(
        root,
        `organize?path=${encodeURIComponent(candidate.path)}&folder=${encodeURIComponent(folder)}`,
        { method: 'POST' }
      ),
      result = await decodeJsonResponse(
        response,
        'Evidence organization',
        decodePathMutationResponse('organized', 'Evidence organization')
      );
    return {
      path: result.path,
      collisionPath: result.collision ? result.existing : undefined,
      ref: result.collision
        ? undefined
        : {
            kind: 'portable',
            systemId: root.systemId,
            path: result.path,
            name: result.path.split('/').pop() ?? candidate.filename
          }
    };
  }
  if (isPortableFile(candidate.ref))
    throw new Error('The selected evidence file does not belong to this browser folder.');
  const location = organizationCleanupDirectory(candidate.path, root.name, 'Archive'),
    canonicalFolder = organizationArtifactStorageFolder(folder, location.organization);
  if (!canonicalFolder) throw new Error('The evidence document-type folder is invalid.');
  if (
    candidate.path.replaceAll('\\', '/').split('/').slice(0, -1).at(-1)?.toUpperCase() ===
    canonicalFolder.toUpperCase()
  )
    return { path: candidate.path, ref: candidate.ref };
  let organizationDirectory = root;
  for (const segment of location.relativeDirectory.split('/').filter(Boolean))
    organizationDirectory = await organizationDirectory.getDirectoryHandle(segment);
  const directory = await organizationDirectory.getDirectoryHandle(canonicalFolder, {
      create: true
    }),
    target = candidate.ref.name,
    targetPath = [location.relativeDirectory, canonicalFolder, target].filter(Boolean).join('/');
  if (await browserFileExists(directory, target))
    return { path: candidate.path, collisionPath: targetPath };
  const source = await candidate.ref.handle.getFile(),
    sourceBytes = new Uint8Array(await source.arrayBuffer()),
    destination = await directory.getFileHandle(target, { create: true }),
    writer = await destination.createWritable();
  await writer.write(sourceBytes);
  await writer.close();
  try {
    const written = await destination.getFile(),
      writtenBytes = new Uint8Array(await written.arrayBuffer());
    if (
      written.size !== source.size ||
      (await sha256Bytes(writtenBytes)) !== (await sha256Bytes(sourceBytes))
    )
      throw new Error('The organized evidence copy could not be verified.');
  } catch (error) {
    await directory.removeEntry(target).catch(() => undefined);
    throw error;
  }
  try {
    await candidate.ref.parent.removeEntry(candidate.ref.name);
  } catch (error) {
    await directory.removeEntry(target).catch(() => undefined);
    throw error;
  }
  return {
    path: targetPath,
    ref: { kind: 'browser', path: targetPath, name: target, parent: directory, handle: destination }
  };
}
export async function normalizeEvidenceDate(
  root: StorageRoot,
  candidate: ScannedEvidence,
  requestedTarget: string
): Promise<EvidenceRenameResult> {
  await requireActiveLease(root);
  const target = preserveEvidenceExtension(candidate.filename, requestedTarget);
  if (target !== safeFilePart(target, 180))
    throw new Error('The normalized evidence filename is invalid or too long.');
  const slash = candidate.path.lastIndexOf('/'),
    targetPath = `${slash >= 0 ? candidate.path.slice(0, slash + 1) : ''}${target}`;
  if (isPortableRoot(root)) {
    const response = await portableRequest(
        root,
        `normalize-date?path=${encodeURIComponent(candidate.path)}&filename=${encodeURIComponent(target)}`,
        { method: 'POST' }
      ),
      result = await decodeJsonResponse(
        response,
        'Evidence date normalization',
        decodePathMutationResponse('renamed', 'Evidence date normalization')
      );
    return {
      path: result.path,
      collisionPath: result.collision ? result.existing : undefined,
      ref: result.collision
        ? undefined
        : {
            kind: 'portable',
            systemId: root.systemId,
            path: result.path,
            name: result.path.split('/').pop() ?? target
          }
    };
  }
  if (isPortableFile(candidate.ref))
    throw new Error('The selected evidence file does not belong to this browser folder.');
  if (await browserFileExists(candidate.ref.parent, target))
    return { path: candidate.path, collisionPath: targetPath };
  const source = await candidate.ref.handle.getFile(),
    sourceBytes = new Uint8Array(await source.arrayBuffer()),
    destination = await candidate.ref.parent.getFileHandle(target, { create: true }),
    writer = await destination.createWritable();
  await writer.write(sourceBytes);
  await writer.close();
  try {
    const written = await destination.getFile(),
      writtenBytes = new Uint8Array(await written.arrayBuffer());
    if (
      written.size !== source.size ||
      (await sha256Bytes(writtenBytes)) !== (await sha256Bytes(sourceBytes))
    )
      throw new Error('The normalized evidence copy could not be verified.');
  } catch (error) {
    await candidate.ref.parent.removeEntry(target).catch(() => undefined);
    throw error;
  }
  try {
    await candidate.ref.parent.removeEntry(candidate.ref.name);
  } catch (error) {
    await candidate.ref.parent.removeEntry(target).catch(() => undefined);
    throw error;
  }
  return {
    path: targetPath,
    ref: {
      kind: 'browser',
      path: targetPath,
      name: target,
      parent: candidate.ref.parent,
      handle: destination
    }
  };
}
export function withStorageBatchTimeout<T>(
  label: string,
  operation: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal
) {
  return withOperationTimeout(operation, {
    timeoutMs: evidenceMoveBatchTimeoutMs,
    message: `${label} did not finish within ten minutes. Processing continued with these files recorded in the error report for reconciliation.`,
    signal
  });
}
export type PortableMoveResult = { path: string; collision?: boolean; existing?: string };
export const portableMoveResult = (
  root: PortableRoot,
  value: PortableMoveResult,
  fallbackName: string
): EvidenceRenameResult => ({
  path: value.path,
  collisionPath: value.collision ? value.existing : undefined,
  ref: value.collision
    ? undefined
    : {
        kind: 'portable',
        systemId: root.systemId,
        path: value.path,
        name: value.path.split('/').pop() ?? fallbackName
      }
});
export async function organizeEvidenceBatch(
  root: StorageRoot,
  moves: { candidate: ScannedEvidence; folder: string }[],
  signal?: AbortSignal
): Promise<EvidenceMoveOutcome<EvidenceRenameResult>[]> {
  if (!isPortableRoot(root))
    return settleEach(moves, move => organizeEvidence(root, move.candidate, move.folder));
  await requireActiveLease(root);
  const response = await portableRequest(root, 'organize-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(moves.map(move => ({ path: move.candidate.path, folder: move.folder }))),
    signal
  });
  return evidenceMoveOutcomes(
    await response.json(),
    moves.length,
    (value: { organized: string; collision?: boolean; existing?: string }, index) =>
      portableMoveResult(
        root,
        { path: value.organized, collision: value.collision, existing: value.existing },
        moves[index]?.candidate.filename ?? ''
      )
  );
}
export async function normalizeEvidenceDateBatch(
  root: StorageRoot,
  renames: { candidate: ScannedEvidence; target: string }[],
  signal?: AbortSignal
): Promise<EvidenceMoveOutcome<EvidenceRenameResult>[]> {
  if (!isPortableRoot(root))
    return settleEach(renames, rename =>
      normalizeEvidenceDate(root, rename.candidate, rename.target)
    );
  const prepared = renames.map(rename => {
      const target = preserveEvidenceExtension(rename.candidate.filename, rename.target);
      return target === safeFilePart(target, 180) ? { rename, target } : undefined;
    }),
    valid = prepared.filter(
      (item): item is { rename: { candidate: ScannedEvidence; target: string }; target: string } =>
        item !== undefined
    );
  let sent: EvidenceMoveOutcome<EvidenceRenameResult>[] = [];
  if (valid.length) {
    await requireActiveLease(root);
    const response = await portableRequest(root, 'normalize-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        valid.map(item => ({ path: item.rename.candidate.path, filename: item.target }))
      ),
      signal
    });
    sent = evidenceMoveOutcomes(
      await response.json(),
      valid.length,
      (value: { renamed: string; collision?: boolean; existing?: string }, index) =>
        portableMoveResult(
          root,
          { path: value.renamed, collision: value.collision, existing: value.existing },
          valid[index]?.target ?? ''
        )
    );
  }
  let next = 0;
  return prepared.map((item): EvidenceMoveOutcome<EvidenceRenameResult> =>
    item
      ? (sent[next++] ?? {
          ok: false,
          error: new Error('The launcher returned no result for this evidence file.')
        })
      : { ok: false, error: new Error('The normalized evidence filename is invalid or too long.') }
  );
}
export async function resolveEvidenceCollision(
  root: StorageRoot,
  candidate: CollisionCandidate,
  keep: 'existing' | 'incoming'
) {
  const loser = keep === 'existing' ? candidate.incoming : candidate.existing,
    winner = keep === 'existing' ? candidate.existing : candidate.incoming,
    loserHash = keep === 'existing' ? candidate.incomingSha256 : candidate.existingSha256,
    archiveFilename =
      candidate.classification === 'Exact Duplicate'
        ? undefined
        : collisionArchiveFilename(loser.filename, loserHash),
    archiveCandidate: ArchiveCandidate = {
      id: `collision-archive:${candidate.id}`,
      userId: candidate.userId ?? '',
      kind: candidate.kind,
      filename: loser.filename,
      path: loser.path,
      currentFilename: winner.filename,
      reason: `${candidate.classification}; operator kept the ${keep === 'existing' ? 'already organized' : 'incoming'} file.`,
      archiveFilename,
      ref: loser.ref
    },
    archived = await archiveEvidence(root, archiveCandidate, undefined, true);
  if (keep === 'existing')
    return {
      archived,
      winnerPath: candidate.existing.path,
      winnerFilename: candidate.existing.filename
    };
  try {
    const targetFolder = candidate.targetFolder ?? artifactStorageFolder(candidate.kind);
    if (candidate.stage === 'Document-Type Organization' && !targetFolder)
      throw new Error(`No canonical folder is configured for ${candidate.kind}.`);
    const result =
      candidate.stage === 'Filename Normalization'
        ? await normalizeEvidenceDate(root, candidate.incoming, candidate.targetFilename)
        : candidate.stage === 'PDF Compression'
          ? {
              path: await compressLooseEvidence(root, {
                id: `collision-compress:${candidate.id}`,
                filename: candidate.incoming.filename,
                path: candidate.incoming.path,
                ref: candidate.incoming.ref
              })
            }
          : await organizeEvidence(root, candidate.incoming, targetFolder!);
    if (result.collisionPath)
      throw new Error(
        `The authoritative incoming file still conflicts with ${result.collisionPath}.`
      );
    applyEvidenceRename(candidate.incoming, result);
    return {
      archived,
      winnerPath: result.path,
      winnerFilename: result.path.split('/').pop() ?? candidate.targetFilename
    };
  } catch (error) {
    return {
      archived,
      winnerPath: candidate.incoming.path,
      winnerFilename: candidate.incoming.filename,
      followUpError: errorDetail(
        error,
        'The previous destination was archived, but the incoming file could not be moved into its canonical location. Run Sync again to finish organizing it.'
      )
    };
  }
}
export async function compressLooseEvidence(
  root: StorageRoot,
  candidate: ZipCandidate,
  signal?: AbortSignal
) {
  throwIfSyncCancelled(signal);
  await requireActiveLease(root);
  if (isPortableRoot(root)) {
    const response = await portableRequest(
        root,
        `compress?path=${encodeURIComponent(candidate.path)}`,
        { method: 'POST', signal }
      ),
      result = await decodeJsonResponse(
        response,
        'Evidence compression',
        decodePathMutationResponse('compressed', 'Evidence compression')
      );
    return result.path;
  }
  throw new Error(
    'Loose-PDF compression is available only in the protected local workspace. Shared-drive evidence is never compressed or removed by the browser.'
  );
}
export type FlattenedSaarArchiveResult = {
  archived: { source: string; archived: string }[];
  compressed: { source: string; compressed: string }[];
  errors: { item: ScannedEvidence; message: string }[];
  removedPaths: Set<string>;
};
export async function archiveFlattenedSaars(
  root: StorageRoot,
  evidence: ScannedEvidence[],
  signal: AbortSignal,
  onProgress?: (processed: number, total: number, filename: string) => void,
  /** Whether this Sync's content check already found the form fillable; undefined reads the file. */
  knownFillable?: (item: ScannedEvidence) => boolean | undefined
): Promise<FlattenedSaarArchiveResult> {
  const candidates = evidence.filter(item => requiresSaarFormClassification(item.filename)),
    result: FlattenedSaarArchiveResult = {
      archived: [],
      compressed: [],
      errors: [],
      removedPaths: new Set<string>()
    };
  if (!candidates.length) return result;
  const classifications = await mapWithConcurrency(
    candidates,
    4,
    async item => {
      try {
        const fillable = knownFillable?.(item);
        if (fillable !== undefined) return { item, flattened: !fillable };
        const { bytes } = await readEvidencePayload(item.ref, signal, 20000, item.filename),
          inspected = inspectEvidenceBytes(item.filename, bytes),
          fields = await readSaarFormFields(inspected.pdfBytes);
        return { item, flattened: !fields.fillable };
      } catch (error) {
        throwIfSyncCancelled(signal);
        return {
          item,
          error: errorDetail(error, 'The SAAR form structure could not be classified.')
        };
      }
    },
    {
      signal,
      onCompleted: (completed, total, index) =>
        onProgress?.(completed, total, candidates[index]?.filename ?? '')
    }
  );
  for (const classification of classifications) {
    throwIfSyncCancelled(signal);
    if ('error' in classification) {
      result.errors.push({ item: classification.item, message: classification.error! });
      continue;
    }
    if (!classification.flattened) continue;
    const original = classification.item;
    let filename = original.filename,
      path = original.path,
      ref = original.ref;
    try {
      if (filename.toLowerCase().endsWith('.pdf')) {
        const compressed = await withStorageMutationTimeout(
            `Compressing flattened SAAR ${filename}`,
            operationSignal =>
              compressLooseEvidence(
                root,
                { id: `flattened-saar-compress:${path}`, filename, path, ref },
                operationSignal
              ),
            signal
          ),
          compressedName = compressed.split('/').pop() ?? '';
        result.compressed.push({ source: path, compressed });
        path = compressed;
        filename = compressedName;
        if (isPortableFile(ref))
          ref = { kind: 'portable', systemId: ref.systemId, path, name: compressedName };
        else
          ref = {
            kind: 'browser',
            path,
            name: compressedName,
            parent: ref.parent,
            handle: await ref.parent.getFileHandle(compressedName)
          };
      }
      const archived = await withStorageMutationTimeout(
        `Permanently archiving flattened SAAR ${filename}`,
        operationSignal =>
          archiveEvidence(
            root,
            {
              id: `flattened-saar:${path}`,
              userId: '',
              kind: 'SAAR',
              filename,
              path,
              currentFilename: '',
              ref
            },
            operationSignal
          ),
        signal
      );
      result.archived.push({ source: original.path, archived });
      result.removedPaths.add(scanPathKey(original.path));
    } catch (error) {
      throwIfSyncCancelled(signal);
      result.errors.push({
        item: original,
        message: errorDetail(
          error,
          'The flattened SAAR could not be compressed and permanently archived.'
        )
      });
    }
  }
  return result;
}
