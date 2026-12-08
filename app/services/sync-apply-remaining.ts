import {
  insideActiveOrganizationFolder,
  insideOrganizationRework,
  insidePermanentSaarArchive
} from './evidence-storage.ts';
import {
  insideArchiveTree,
  organizationFromFolderPath
} from '../application/document-renamer-utils.ts';
import {
  evidenceFilenamePassesStorageGate,
  filenameIdentityMatches,
  filenameMatchesKind,
  identityFromFilename
} from '../lib/filename-utils.ts';
import {
  distinctByPath,
  retainUnfinishedCleanup,
  selectLoosePdfCleanupCandidates
} from '../lib/cleanup-utils.ts';
import { requiredKinds } from '../application/user-status-utils.ts';
import type { buildVerifiedSyncRecords } from './sync-apply-records.ts';
import type {
  ArchiveCandidate,
  PendingSync,
  ScannedEvidence,
  SyncCandidate,
  SyncNewUser
} from '../application/tracker-workflow-types.ts';
import type { UserRecord } from '../domain/tracker-models.ts';

/** What findVerifiedSyncRemaining uses from applyVerifiedSync. */
export type FindVerifiedSyncRemainingInput = {
  approved: Set<string>;
  archivedIds: Set<string>;
  archiveFailures: string[];
  collisionFailures: string[];
  collisionResolvedIds: Set<string>;
  compressedIds: Set<string>;
  compressionFailures: string[];
  currentEvidence: ScannedEvidence[];
  duplicateArchiveCandidates: (
    usersToCheck: UserRecord[],
    evidence: ScannedEvidence[],
    updates: SyncCandidate[],
    mappedFolderName?: string
  ) => ArchiveCandidate[];
  journalFailure: string;
  matchedDiscoveryFailures: string[];
  nextUsers: ReturnType<typeof buildVerifiedSyncRecords>['nextUsers'];
  pendingSync: PendingSync;
  provenanceFailures: string[];
  remainingCandidates: SyncCandidate[];
  remainingNewUsers: SyncNewUser[];
  reworkedIds: Set<string>;
  reworkFailures: string[];
};

/**
 * Verified Sync's remaining work: collects the failures to report and works out what is left for Sync Review, the
 * evidence, collisions, Rework, archives and ZIPs not yet handled, and whether cleanup review should follow. Moved
 * unchanged from applyVerifiedSync.
 */
export function findVerifiedSyncRemaining(input: FindVerifiedSyncRemainingInput) {
  const {
    approved,
    archivedIds,
    archiveFailures,
    collisionFailures,
    collisionResolvedIds,
    compressedIds,
    compressionFailures,
    currentEvidence,
    duplicateArchiveCandidates,
    journalFailure,
    matchedDiscoveryFailures,
    nextUsers,
    pendingSync,
    provenanceFailures,
    remainingCandidates,
    remainingNewUsers,
    reworkedIds,
    reworkFailures
  } = input;
  const failures = [
      ...(journalFailure ? [journalFailure] : []),
      ...matchedDiscoveryFailures,
      ...provenanceFailures,
      ...collisionFailures,
      ...reworkFailures,
      ...compressionFailures,
      ...archiveFailures
    ],
    remainingEvidence = currentEvidence,
    refreshedActiveEvidence = remainingEvidence.filter(
      item =>
        !insideOrganizationRework(item.path) &&
        !insideArchiveTree(item.path) &&
        !insidePermanentSaarArchive(item.path) &&
        evidenceFilenamePassesStorageGate(
          item.filename,
          organizationFromFolderPath(
            item.path,
            pendingSync.handle.name,
            identityFromFilename(item.filename)
          ),
          pendingSync.systemId
        )
    ),
    remainingCollisions = retainUnfinishedCleanup(
      pendingSync.collisionCandidates,
      collisionResolvedIds
    ),
    remainingRework = retainUnfinishedCleanup(pendingSync.reworkCandidates, reworkedIds),
    unfinishedArchives = retainUnfinishedCleanup(pendingSync.archiveCandidates, archivedIds)
      .filter(
        candidate => !candidate.requiresCandidateId || approved.has(candidate.requiresCandidateId)
      )
      .map(candidate => ({ ...candidate, requiresCandidateId: undefined })),
    detectedArchives = duplicateArchiveCandidates(
      nextUsers,
      refreshedActiveEvidence,
      [],
      pendingSync.handle.name
    ),
    remainingArchives = distinctByPath([...unfinishedArchives, ...detectedArchives]),
    excludedCleanupPaths = [
      ...remainingArchives.map(candidate => candidate.path),
      ...remainingRework.map(candidate => candidate.path),
      ...remainingCollisions.flatMap(candidate => [
        candidate.incoming.path,
        candidate.existing.path
      ])
    ],
    excludedCleanupKeys = new Set(
      excludedCleanupPaths.map(path => path.replaceAll('\\', '/').toUpperCase())
    ),
    unfinishedZips = retainUnfinishedCleanup(pendingSync.zipCandidates, compressedIds).filter(
      candidate => !excludedCleanupKeys.has(candidate.path.replaceAll('\\', '/').toUpperCase())
    ),
    detectedZips = selectLoosePdfCleanupCandidates(
      refreshedActiveEvidence,
      nextUsers,
      (item, user) =>
        filenameIdentityMatches(item.filename, user) &&
        requiredKinds(user).some(kind => filenameMatchesKind(item.filename, kind, user.systemId)),
      excludedCleanupPaths,
      item => insideActiveOrganizationFolder(item.path, pendingSync.handle.name)
    ).map(item => ({
      id: `zip:${item.id}`,
      filename: item.filename,
      path: item.path,
      ref: item.ref
    })),
    remainingZips = distinctByPath([...unfinishedZips, ...detectedZips]),
    remainingCount =
      remainingArchives.length +
      remainingZips.length +
      remainingRework.length +
      remainingCollisions.length,
    remainingUpdateCount = remainingCandidates.length + remainingNewUsers.length,
    remainingReviewCount = remainingCount + remainingUpdateCount,
    continueToCleanup = remainingCount > 0;
  return {
    continueToCleanup,
    failures,
    remainingArchives,
    remainingCollisions,
    remainingCount,
    remainingEvidence,
    remainingReviewCount,
    remainingRework,
    remainingUpdateCount,
    remainingZips
  };
}
