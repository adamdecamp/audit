import {
  type ArchiveCandidate,
  type CollisionCandidate,
  type PendingSync,
  type ReworkCandidate,
  type ScannedEvidence,
  type SyncCandidate,
  type SyncNewUser
} from '../application/tracker-workflow-types.ts';
import { type ChangeRecord, type UserRecord } from '../domain/tracker-models.ts';
import {
  hashEvidenceContainer,
  insidePermanentSaarArchive,
  refreshEvidenceLocations
} from './evidence-storage.ts';
import { canonicalArtifactKind, identityFromFilename } from '../lib/filename-utils.ts';
import { currentActor, isPortableRoot } from './storage-session.ts';
import {
  applyConfirmedUserMatches,
  retryableSyncCandidates,
  successfulMatchedProfileCount
} from '../application/sync-user-match-application.ts';
import {
  applySyncArtifactProvenance,
  clearComplianceNotificationHistory,
  saarAccountMetadataChanged
} from '../application/workflow-utils.ts';
import { changeDescription } from '../domain/change-description.ts';
import { scanPathKey } from './system-storage.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import { normalizePrivilegedTypes } from '../lib/privileged-type-utils.ts';
import { verifySyncProvenance } from '../lib/provenance-utils.ts';

import { type ZipCandidate } from '../application/tracker-workflow-types.ts';
import { type RelabeledArtifactMove } from '../application/sync-user-match-application.ts';
import { type UpdateProcessing } from './sync-phase-types.ts';

/** What the verification step reads from the Sync review being applied. */
export type VerifyAppliedSyncEvidenceInput = {
  actionTotal: number;
  approved: Set<string>;
  approvedReactivations: Set<string>;
  byUser: Map<string, SyncCandidate[]>;
  collisionEvidenceResults: Map<string, { filename: string; path: string }>;
  collisionResolvedIds: Set<string>;
  collisionWinners: Map<
    string,
    { kind: string; filename: string; path: string; incoming: boolean }
  >;
  compressedIds: Set<string>;
  compressionResults: Map<string, { filename: string; path: string }>;
  matchedDiscoveryRemaining: SyncNewUser[];
  matchedEvidenceMoves: RelabeledArtifactMove[];
  matchedResult: Awaited<ReturnType<typeof applyConfirmedUserMatches>>;
  newDiscoveries: SyncNewUser[];
  pendingSync: PendingSync;
  processedActions: number;
  reworkedPathKeys: Set<string>;
  selectedCollisions: CollisionCandidate[];
  selectedZips: ZipCandidate[];
  structuralUsers: UserRecord[];
  successfulArchives: ArchiveCandidate[];
  successfulRework: ReworkCandidate[];
  touchedArtifactKeys: Set<string>;
  updateProcessing: UpdateProcessing;
};

/**
 * After the approved moves of a Sync review: re-reads where the touched evidence now is, verifies each changed
 * record's provenance against it, and works out the users to save and what stays in the review. Moved unchanged
 * out of applyVerifiedSync.
 */
export async function verifyAppliedSyncEvidence(input: VerifyAppliedSyncEvidenceInput) {
  const {
    actionTotal,
    approved,
    approvedReactivations,
    byUser,
    collisionEvidenceResults,
    collisionResolvedIds,
    collisionWinners,
    compressedIds,
    compressionResults,
    matchedDiscoveryRemaining,
    matchedEvidenceMoves,
    matchedResult,
    newDiscoveries,
    pendingSync,
    processedActions,
    reworkedPathKeys,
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
          updateProcessing(phase, completed, total, targets[index]?.artifact.filename, 'files')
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
  const provenanceFailures = provenanceResult.failures.map(
      result => `${result.target.artifact.filename}: ${oneLine(result.error)}`
    ),
    failedArtifactKeys = new Set(
      provenanceResult.failures.map(
        result =>
          `${result.target.user.id}:${canonicalArtifactKind(result.target.artifact.kind ?? '')}`
      )
    ),
    discoveredUserIds = new Set(newDiscoveries.map(item => item.record.id)),
    failedNewUserIds = new Set(
      provenanceResult.failures
        .filter(
          result =>
            discoveredUserIds.has(result.target.user.id) &&
            canonicalArtifactKind(result.target.artifact.kind ?? '') === 'SAAR'
        )
        .map(result => result.target.user.id)
    ),
    priorUsersById = new Map(pendingSync.users.map(user => [user.id, user])),
    eligibleStructuralUsers = structuralUsers
      .filter(user => !failedNewUserIds.has(user.id))
      .map(user => {
        const failedKinds = new Set(
          Array.from(failedArtifactKeys)
            .filter(key => key.startsWith(`${user.id}:`))
            .map(key => key.slice(user.id.length + 1))
        );
        if (!failedKinds.size) return user;
        const artifacts = user.artifacts.filter(
            artifact => !failedKinds.has(canonicalArtifactKind(artifact.kind))
          ),
          prior = priorUsersById.get(user.id);
        if (prior)
          for (const artifact of prior.artifacts)
            if (failedKinds.has(canonicalArtifactKind(artifact.kind))) artifacts.push(artifact);
        return {
          ...user,
          email: prior && failedKinds.has('SAAR') ? prior.email : user.email,
          artifacts
        };
      }),
    verifiedTouchedArtifactKeys = new Set(
      Array.from(touchedArtifactKeys).filter(
        key => !failedArtifactKeys.has(key) && !failedNewUserIds.has(key.slice(0, key.indexOf(':')))
      )
    ),
    successfulReactivationIds = new Set(
      Array.from(approvedReactivations).filter(userId =>
        verifiedTouchedArtifactKeys.has(`${userId}:SAAR`)
      )
    ),
    reactivationById = new Map(pendingSync.reactivationCandidates.map(item => [item.userId, item])),
    reactivationTimestamp = new Date().toISOString(),
    accountUpdatedUsers = eligibleStructuralUsers.map(user => {
      const match = (byUser.get(user.id) ?? []).find(
        candidate =>
          candidate.kind === 'SAAR' &&
          candidate.roles &&
          verifiedTouchedArtifactKeys.has(`${user.id}:SAAR`)
      );
      if (!match?.roles) return user;
      const roles = [...match.roles],
        privilegedTypes = normalizePrivilegedTypes(match.privilegedTypes ?? []);
      if (
        !saarAccountMetadataChanged(
          user,
          roles.includes('Privileged') ? 'Privileged' : 'General',
          privilegedTypes
        )
      )
        return user;
      const change: ChangeRecord = {
        timestamp: reactivationTimestamp,
        actor: currentActor(),
        action: 'Update account role from verified SAAR',
        description: changeDescription(
          `Verified SAAR ${match.filename} changed the account metadata to ${roles.join(', ')}${privilegedTypes.length ? ` (${privilegedTypes.map(type => `_${type}`).join(', ')})` : ''}.`
        ),
        rolesBefore: [...user.roles],
        rolesAfter: roles,
        files: [match.filename]
      };
      return {
        ...user,
        roles,
        privilegedTypes,
        privilegedUsernames: roles.includes('Privileged') ? user.privilegedUsernames : [],
        changes: [...(user.changes ?? []), change]
      };
    }),
    statusUpdatedUsers = accountUpdatedUsers.map(user => {
      if (!successfulReactivationIds.has(user.id)) return user;
      const item = reactivationById.get(user.id);
      if (!item) return user;
      const change: ChangeRecord = {
        timestamp: reactivationTimestamp,
        actor: currentActor(),
        action: 'Re-enable user from operator-approved Sync review',
        description: `Operator approved reactivation after verifying active SAAR ${item.filename} dated ${item.activeDate} is newer than disabled SAAR date ${item.disabledDate}.`,
        rolesBefore: [...user.roles],
        rolesAfter: [...user.roles],
        files: [item.filename]
      };
      return { ...user, disabled: false, changes: [...(user.changes ?? []), change] };
    }),
    cleanupUpdatedUserIds = new Set([
      ...successfulArchives.map(candidate => candidate.userId),
      ...pendingSync.users
        .filter(user =>
          user.artifacts.some(
            artifact => artifact.path && reworkedPathKeys.has(scanPathKey(artifact.path))
          )
        )
        .map(user => user.id),
      ...Array.from(collisionWinners.keys(), key => key.slice(0, key.indexOf(':')))
    ]),
    updatedUserIds = new Set([
      ...Array.from(verifiedTouchedArtifactKeys, value => value.slice(0, value.indexOf(':'))),
      ...pendingSync.disabledStatusUpdates.map(item => item.userId),
      ...successfulReactivationIds,
      ...cleanupUpdatedUserIds
    ]),
    provenanceEvidence = provenanceVerified.map(result => result.evidence),
    nextUsers = applySyncArtifactProvenance(
      statusUpdatedUsers,
      verifiedTouchedArtifactKeys,
      provenanceEvidence,
      reactivationTimestamp,
      currentActor()
    ).map(user => (updatedUserIds.has(user.id) ? clearComplianceNotificationHistory(user) : user)),
    remainingCandidates = retryableSyncCandidates(
      pendingSync.candidates,
      matchedResult.candidates,
      approved,
      failedArtifactKeys
    ),
    remainingReactivationCandidates = pendingSync.reactivationCandidates.filter(
      item => approvedReactivations.has(item.userId) && !successfulReactivationIds.has(item.userId)
    ),
    remainingNewUsers = [
      ...newDiscoveries.filter(item => failedNewUserIds.has(item.record.id)),
      ...matchedDiscoveryRemaining
    ],
    appliedCandidateCount = Math.max(
      0,
      approved.size -
        remainingCandidates.filter(candidate => !candidate.id.startsWith('identity-match:')).length
    ),
    appliedNewUserCount = Math.max(0, newDiscoveries.length - failedNewUserIds.size),
    appliedExistingMatchCount = successfulMatchedProfileCount(
      matchedResult.candidates,
      verifiedTouchedArtifactKeys
    );
  return {
    nextUsers,
    provenanceFailures,
    appliedExistingMatchCount,
    currentEvidence,
    remainingCandidates,
    remainingNewUsers,
    failedNewUserIds,
    appliedCandidateCount,
    appliedNewUserCount,
    successfulReactivationIds,
    remainingReactivationCandidates
  };
}
