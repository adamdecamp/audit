import type {
  ArchiveCandidate,
  CollisionCandidate,
  PendingSync,
  ReworkCandidate,
  ScannedEvidence,
  ZipCandidate
} from '../application/tracker-workflow-types.ts';
import {
  hashEvidenceContainer,
  insidePermanentSaarArchive,
  refreshEvidenceLocations
} from './evidence-storage.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import { identityFromFilename } from '../lib/filename-utils.ts';
import { isPortableRoot } from './storage-session.ts';
import { scanPathKey } from './system-storage.ts';
import { verifySyncProvenance } from '../lib/provenance-utils.ts';
import type { SyncSessionContext } from './sync-session.ts';
import type { updateVerifiedSyncUsers } from './sync-apply-users.ts';
import type { RelabeledArtifactMove } from '../application/sync-user-match-application.ts';

/** What verifyVerifiedSyncProvenance uses from applyVerifiedSync. */
export type VerifyVerifiedSyncProvenanceInput = {
  actionTotal: number;
  collisionEvidenceResults: Map<string, { filename: string; path: string }>;
  collisionResolvedIds: Set<string>;
  compressedIds: Set<string>;
  compressionResults: Map<string, { filename: string; path: string }>;
  matchedEvidenceMoves: RelabeledArtifactMove[];
  pendingSync: PendingSync;
  processedActions: number;
  selectedCollisions: CollisionCandidate[];
  selectedZips: ZipCandidate[];
  structuralUsers: ReturnType<typeof updateVerifiedSyncUsers>['structuralUsers'];
  successfulArchives: ArchiveCandidate[];
  successfulRework: ReworkCandidate[];
  touchedArtifactKeys: Set<string>;
  updateProcessing: SyncSessionContext['updateProcessing'];
};

/**
 * Verified Sync's provenance check: rereads the evidence the earlier stages touched and verifies its provenance,
 * retrying once after refreshing evidence locations. Moved unchanged from applyVerifiedSync.
 */
export async function verifyVerifiedSyncProvenance(input: VerifyVerifiedSyncProvenanceInput) {
  const {
    actionTotal,
    collisionEvidenceResults,
    collisionResolvedIds,
    compressedIds,
    compressionResults,
    matchedEvidenceMoves,
    pendingSync,
    processedActions,
    selectedCollisions,
    selectedZips,
    structuralUsers,
    successfulArchives,
    successfulRework,
    touchedArtifactKeys,
    updateProcessing
  } = input;
  const currentProvenanceEvidence = (items: ScannedEvidence[]) =>
      items
        .filter(item => !insidePermanentSaarArchive(item.path))
        .map(item => ({
          ...item,
          folderOrganization: organizationFromFolderPath(
            item.path,
            pendingSync.handle.name,
            identityFromFilename(item.filename)
          )
        })),
    provenanceTargets = structuralUsers.flatMap(user =>
      user.artifacts
        .filter(artifact => touchedArtifactKeys.has(`${user.id}:${artifact.kind}`))
        .map(artifact => ({ user, artifact }))
    );
  let currentEvidence: ScannedEvidence[];
  if (isPortableRoot(pendingSync.handle)) {
    const portableHandle = pendingSync.handle,
      byPath = new Map(pendingSync.evidence.map(item => [scanPathKey(item.path), item])),
      remove = (path: string) => byPath.delete(scanPathKey(path)),
      add = (path: string, filename: string) =>
        byPath.set(scanPathKey(path), {
          id: path,
          path,
          filename,
          ref: { kind: 'portable', systemId: portableHandle.systemId, path, name: filename }
        });
    for (const move of matchedEvidenceMoves) {
      if (move.before.path) remove(move.before.path);
      if (move.after.path) add(move.after.path, move.after.filename);
    }
    for (const candidate of successfulRework) remove(candidate.path);
    for (const candidate of successfulArchives) remove(candidate.path);
    for (const candidate of selectedZips)
      if (compressedIds.has(candidate.id)) remove(candidate.path);
    for (const result of compressionResults.values()) add(result.path, result.filename);
    for (const candidate of selectedCollisions)
      if (collisionResolvedIds.has(candidate.id)) {
        remove(candidate.incoming.path);
        remove(candidate.existing.path);
        const result = collisionEvidenceResults.get(candidate.id);
        if (result) add(result.path, result.filename);
      }
    currentEvidence = currentProvenanceEvidence(Array.from(byPath.values()));
  } else {
    updateProcessing(
      'Refreshing Current Evidence Locations',
      processedActions,
      actionTotal,
      'Reading filenames, paths, sizes, and modified times only; PDF contents are not reopened.',
      'actions'
    );
    const provenanceLocations = await refreshEvidenceLocations(
      pendingSync.handle,
      undefined,
      undefined,
      pendingSync.organization,
      pendingSync.fullRescan
    );
    currentEvidence = currentProvenanceEvidence(provenanceLocations.evidence);
  }
  const verifyProvenance = (targets: typeof provenanceTargets, phase: string) =>
    verifySyncProvenance(
      targets,
      currentEvidence,
      match => hashEvidenceContainer(match.ref, match.filename),
      {
        concurrency: 4,
        onCompleted: (completed, total, index) =>
          updateProcessing(phase, completed, total, targets[index].artifact.filename, 'files')
      }
    );
  let provenanceResult = await verifyProvenance(
    provenanceTargets,
    'Verifying Updated Evidence Provenance'
  );
  const provenanceVerified = [...provenanceResult.verified];
  if (provenanceResult.failures.length) {
    updateProcessing(
      'Refreshing Stale Evidence References',
      0,
      provenanceResult.failures.length,
      'Refreshing filenames and paths once without reopening unrelated PDF contents.',
      'files'
    );
    const retryLocations = await refreshEvidenceLocations(
      pendingSync.handle,
      undefined,
      undefined,
      pendingSync.organization,
      pendingSync.fullRescan
    );
    currentEvidence = currentProvenanceEvidence(retryLocations.evidence);
    provenanceResult = await verifyProvenance(
      provenanceResult.failures.map(result => result.target),
      'Retrying Updated Evidence Provenance'
    );
    provenanceVerified.push(...provenanceResult.verified);
  }
  return { currentEvidence, provenanceResult, provenanceVerified };
}
