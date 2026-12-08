import { oneLineText as oneLine } from '../lib/error-utils.ts';
import { canonicalArtifactKind } from '../lib/filename-utils.ts';
import { normalizePrivilegedTypes } from '../lib/privileged-type-utils.ts';
import {
  applySyncArtifactProvenance,
  clearComplianceNotificationHistory,
  saarAccountMetadataChanged
} from '../application/workflow-utils.ts';
import type { ChangeRecord } from '../domain/tracker-models.ts';
import { currentActor } from './storage-session.ts';
import { changeDescription } from '../domain/change-description.ts';
import { scanPathKey } from './system-storage.ts';
import {
  retryableSyncCandidates,
  successfulMatchedProfileCount
} from '../application/sync-user-match-application.ts';
import type { applyDiscoveriesAndCollisions } from './sync-apply-discoveries.ts';
import type { updateVerifiedSyncUsers } from './sync-apply-users.ts';
import type { verifyVerifiedSyncProvenance } from './sync-apply-provenance.ts';
import type {
  ArchiveCandidate,
  PendingSync,
  SyncCandidate,
  SyncNewUser
} from '../application/tracker-workflow-types.ts';

/** What buildVerifiedSyncRecords uses from applyVerifiedSync. */
export type BuildVerifiedSyncRecordsInput = {
  approved: Set<string>;
  approvedReactivations: Set<string>;
  byUser: Map<string, SyncCandidate[]>;
  collisionWinners: Map<
    string,
    { kind: string; filename: string; path: string; incoming: boolean }
  >;
  matchedDiscoveryRemaining: SyncNewUser[];
  matchedResult: Awaited<ReturnType<typeof applyDiscoveriesAndCollisions>>['matchedResult'];
  newDiscoveries: SyncNewUser[];
  pendingSync: PendingSync;
  provenanceResult: Awaited<ReturnType<typeof verifyVerifiedSyncProvenance>>['provenanceResult'];
  provenanceVerified: Awaited<
    ReturnType<typeof verifyVerifiedSyncProvenance>
  >['provenanceVerified'];
  reworkedPathKeys: Set<string>;
  structuralUsers: ReturnType<typeof updateVerifiedSyncUsers>['structuralUsers'];
  successfulArchives: ArchiveCandidate[];
  touchedArtifactKeys: Set<string>;
};

/**
 * Verified Sync's records: keeps only the user changes whose evidence passed the provenance check, applies the
 * approved reactivations and account updates, and counts what was applied and what remains. Moved unchanged from
 * applyVerifiedSync.
 */
export function buildVerifiedSyncRecords(input: BuildVerifiedSyncRecordsInput) {
  const {
    approved,
    approvedReactivations,
    byUser,
    collisionWinners,
    matchedDiscoveryRemaining,
    matchedResult,
    newDiscoveries,
    pendingSync,
    provenanceResult,
    provenanceVerified,
    reworkedPathKeys,
    structuralUsers,
    successfulArchives,
    touchedArtifactKeys
  } = input;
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
    appliedCandidateCount,
    appliedExistingMatchCount,
    appliedNewUserCount,
    failedNewUserIds,
    nextUsers,
    provenanceFailures,
    remainingCandidates,
    remainingNewUsers,
    remainingReactivationCandidates,
    successfulReactivationIds
  };
}
