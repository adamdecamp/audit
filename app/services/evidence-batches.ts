// Evidence files, the batched archive, Rework, compress, and unarchive actions, for both launcher and browser folders.
// Split unchanged out of evidence-storage.ts.
import {
  evidenceMoveOutcomes,
  runEvidenceMoveBatches,
  settleEach,
  type EvidenceMoveOutcome
} from '../application/evidence-move-batch.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import type { Artifact, UserRecord } from '../domain/tracker-models.ts';
import type {
  ArchiveCandidate,
  PortableRoot,
  ReworkCandidate,
  StorageRoot,
  ZipCandidate
} from '../application/tracker-workflow-types.ts';
import { isPortableRoot, portableRequest, requireActiveLease } from './storage-session.ts';
import { archiveEvidence, artifactEvidenceReference } from './evidence-archive.ts';
import { moveEvidenceToRework } from './evidence-rework.ts';
import { withStorageBatchTimeout, compressLooseEvidence } from './evidence-organize.ts';

type EvidenceBatchAction = {
  action: 'archive' | 'rework' | 'compress' | 'unarchive';
  path: string;
  filename?: string;
  rework?: boolean;
};
/** Sends several Clean Up, Unarchive, or archive actions in one launcher request; every file keeps its own result or error. */
async function evidenceActionBatch<Value>(
  root: PortableRoot,
  items: EvidenceBatchAction[],
  convert: (value: Record<string, unknown>) => Value,
  signal?: AbortSignal
) {
  throwIfSyncCancelled(signal);
  await requireActiveLease(root);
  const response = await portableRequest(root, 'evidence-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(items),
    signal
  });
  return evidenceMoveOutcomes(await response.json(), items.length, convert);
}
export async function archiveEvidenceBatch(
  root: StorageRoot,
  candidates: ArchiveCandidate[],
  signal?: AbortSignal,
  allowReworkSource = false
): Promise<EvidenceMoveOutcome<string>[]> {
  if (!isPortableRoot(root))
    return settleEach(candidates, candidate =>
      archiveEvidence(root, candidate, signal, allowReworkSource)
    );
  return evidenceActionBatch(
    root,
    candidates.map(candidate => ({
      action: 'archive',
      path: candidate.path,
      filename: candidate.archiveFilename ?? '',
      rework: allowReworkSource
    })),
    value => value.archived as string,
    signal
  );
}
export async function reworkEvidenceBatch(
  root: StorageRoot,
  candidates: ReworkCandidate[],
  signal?: AbortSignal
): Promise<EvidenceMoveOutcome<string>[]> {
  if (!isPortableRoot(root))
    return settleEach(candidates, candidate => moveEvidenceToRework(root, candidate, signal));
  return evidenceActionBatch(
    root,
    candidates.map(candidate => ({ action: 'rework', path: candidate.path })),
    value => value.reworked as string,
    signal
  );
}
export async function compressEvidenceBatch(
  root: StorageRoot,
  candidates: ZipCandidate[],
  signal?: AbortSignal
): Promise<EvidenceMoveOutcome<string>[]> {
  if (!isPortableRoot(root))
    return settleEach(candidates, candidate => compressLooseEvidence(root, candidate, signal));
  return evidenceActionBatch(
    root,
    candidates.map(candidate => ({ action: 'compress', path: candidate.path })),
    value => value.compressed as string,
    signal
  );
}
export type UnarchiveBatchResult = {
  unarchived: string;
  sourceRemoved: boolean;
  sourcePreserved?: boolean;
};
export async function unarchiveEvidenceBatch(
  root: StorageRoot,
  paths: string[],
  signal?: AbortSignal
): Promise<EvidenceMoveOutcome<UnarchiveBatchResult>[]> {
  if (!isPortableRoot(root))
    return paths.map(() => ({
      ok: false,
      error: new Error('Unarchive is available only from the Windows launcher.')
    }));
  return evidenceActionBatch(
    root,
    paths.map(path => ({ action: 'unarchive', path })),
    value => value as unknown as UnarchiveBatchResult,
    signal
  );
}
/** Archives several files for one user in batches, keeping one outcome per file in order. A file whose stored path cannot be resolved fails on its own. */
export async function archiveArtifactsBatch(
  root: StorageRoot,
  owner: UserRecord,
  artifacts: Artifact[]
): Promise<EvidenceMoveOutcome<string>[]> {
  const located = await settleEach(artifacts, artifact =>
      artifactEvidenceReference(root, owner, artifact)
    ),
    ready = located.flatMap((item, index) => {
      // settleEach returns one result per artifact, in order.
      const artifact = artifacts[index];
      return item.ok && artifact
        ? [
            {
              index,
              candidate: {
                id: `commit:${owner.id}:${item.value.path}`,
                userId: owner.id,
                kind: artifact.kind,
                filename: artifact.filename,
                path: item.value.path,
                currentFilename: artifact.filename,
                ref: item.value.ref
              }
            }
          ]
        : [];
    });
  const outcomes: EvidenceMoveOutcome<string>[] = located.map(item =>
    item.ok
      ? { ok: false, error: new Error('The file was not archived.') }
      : { ok: false, error: item.error }
  );
  await runEvidenceMoveBatches(
    ready,
    batch =>
      withStorageBatchTimeout(
        `Archiving ${batch.length} file${batch.length === 1 ? '' : 's'}`,
        signal =>
          archiveEvidenceBatch(
            root,
            batch.map(item => item.candidate),
            signal
          )
      ),
    (item, outcome) => {
      outcomes[item.index] = outcome;
    }
  );
  return outcomes;
}
