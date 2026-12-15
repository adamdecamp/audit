import {
  type ArchiveCandidate,
  type ScannedEvidence,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import { type UserRecord } from '../domain/tracker-models.ts';
import { insideActiveOrganizationFolder } from './evidence-storage.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import {
  filenameIdentityMatches,
  filenameMatchesKind,
  identityFromFilename,
  identityKey
} from '../lib/filename-utils.ts';
import { selectLoosePdfCleanupCandidates } from '../lib/cleanup-utils.ts';
import { errorAuditAction, errorDetail } from '../lib/error-utils.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { requiredKinds } from '../application/user-status-utils.ts';

import { type SyncSessionContext } from './sync-session.ts';
import { type UpdateProcessing } from './sync-phase-types.ts';
import { identityOrganizationKey } from './sync-identity.ts';

/** What the duplicate step reads from the Sync in progress. */
export type FindSyncDuplicateCandidatesInput = {
  activeEvidence: ScannedEvidence[];
  archiveCandidates: ArchiveCandidate[];
  conflictingIdentityScopes: Set<string>;
  controller: AbortController;
  excludedCleanupPaths: string[];
  forceFull: boolean;
  h: StorageRoot;
  hashPdfOnce: SyncSessionContext['hashPdfOnce'];
  knownUsers: UserRecord[];
  legacyImport: boolean;
  normalizationAudits: string[];
  sourceUsersById: Map<string, UserRecord>;
  systemId: string;
  updateProcessing: UpdateProcessing;
};

/**
 * The Sync's duplicate step: proposes loose PDFs that a ZIP already holds for cleanup (Daily Sync only), and
 * hashes the evidence that may duplicate other evidence so the review can group identical files. Moved unchanged
 * out of syncMapped.
 */
export async function findSyncDuplicateCandidates(input: FindSyncDuplicateCandidatesInput) {
  const {
    activeEvidence,
    archiveCandidates,
    conflictingIdentityScopes,
    controller,
    excludedCleanupPaths,
    forceFull,
    h,
    hashPdfOnce,
    knownUsers,
    legacyImport,
    normalizationAudits,
    sourceUsersById,
    systemId,
    updateProcessing
  } = input;
  const zipCandidates =
    forceFull || legacyImport
      ? []
      : selectLoosePdfCleanupCandidates(
          activeEvidence,
          knownUsers.filter(
            user =>
              !conflictingIdentityScopes.has(
                identityOrganizationKey(user.last, user.first, user.organization)
              )
          ),
          (item, user) =>
            filenameIdentityMatches(item.filename, user) &&
            requiredKinds(user).some(kind => filenameMatchesKind(item.filename, kind, systemId)),
          excludedCleanupPaths,
          item => insideActiveOrganizationFolder(item.path, h.name)
        ).map(item => ({
          id: `zip:${item.id}`,
          filename: item.filename,
          path: item.path,
          ref: item.ref
        }));
  const duplicateReviewKeys = new Set<string>();
  for (const candidate of archiveCandidates) {
    const user = sourceUsersById.get(candidate.userId);
    if (user) duplicateReviewKeys.add(identityKey(user.last, user.first));
  }
  const duplicateHashTargets = activeEvidence.filter(item => {
    const identity = identityFromFilename(item.filename);
    return identity && duplicateReviewKeys.has(identityKey(identity.last, identity.first));
  });
  const hashedEvidence: { filename: string; path: string; sha256: string }[] = [];
  if (duplicateHashTargets.length) {
    const hashResults = await mapWithConcurrency(
      duplicateHashTargets,
      4,
      async item => {
        try {
          return { item, sha256: await hashPdfOnce(item, controller.signal) };
        } catch (error) {
          throwIfSyncCancelled(controller.signal);
          return {
            item,
            error: errorDetail(error, 'Duplicate-content hashing could not read this file.')
          };
        }
      },
      {
        signal: controller.signal,
        onCompleted: (completed, total, index) =>
          updateProcessing(
            'Checking Duplicate PDF Content',
            completed,
            total,
            `Completed ${completed} of ${total}: ${duplicateHashTargets[index]?.filename ?? ''}`,
            'files'
          )
      }
    );
    for (const result of hashResults)
      if ('sha256' in result)
        hashedEvidence.push({
          filename: result.item.filename,
          path: result.item.path,
          sha256: result.sha256!
        });
      else
        normalizationAudits.push(
          errorAuditAction(
            `Duplicate-content hashing skipped ${result.item.path}.`,
            result.error ?? 'The file could not be hashed.'
          )
        );
  }
  return { hashedEvidence, zipCandidates };
}
