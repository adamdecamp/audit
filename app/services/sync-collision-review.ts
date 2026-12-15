import {
  type CollisionCandidate,
  type CollisionStage,
  type ScannedEvidence,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import { type UserRecord } from '../domain/tracker-models.ts';
import { insideOrganizationRework, insidePermanentSaarArchive } from './evidence-storage.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import {
  allEvidenceKinds,
  filenameMatchesKind,
  identityFromFilename,
  identityKey
} from '../lib/filename-utils.ts';
import { isPortableRoot } from './storage-session.ts';
import {
  classifyEvidenceCollision,
  distinctByPath,
  findLoosePdfZipCollisions
} from '../lib/cleanup-utils.ts';
import { scanPathKey } from './system-storage.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import { errorDetail } from '../lib/error-utils.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';

import { type SyncSessionContext } from './sync-session.ts';
import {
  type CollisionDraft,
  type QueueCollision,
  type SyncScanResult,
  type UpdateProcessing
} from './sync-phase-types.ts';
import { identityOrganizationKey } from './sync-identity.ts';

/** What the collision step reads from the Sync in progress. */
export type ReviewSyncCollisionsInput = {
  collisionDrafts: CollisionDraft[];
  controller: AbortController;
  h: StorageRoot;
  hashPdfOnce: SyncSessionContext['hashPdfOnce'];
  queueCollision: QueueCollision;
  scanResult: SyncScanResult;
  sourceUsers: UserRecord[];
  systemId: string;
  updateProcessing: UpdateProcessing;
};

/**
 * The Sync's collision step: adds loose PDF and ZIP pairs to the collisions found while renaming, hashes both
 * sides of each pair, and builds the collision candidates for review. The files on either side of a candidate leave
 * the rejected list. Moved unchanged out of syncMapped.
 */
export async function reviewSyncCollisions(input: ReviewSyncCollisionsInput) {
  const {
    collisionDrafts,
    controller,
    h,
    hashPdfOnce,
    queueCollision,
    scanResult,
    sourceUsers,
    systemId,
    updateProcessing
  } = input;
  for (const collision of findLoosePdfZipCollisions(
    scanResult.evidence.filter(
      item => !insidePermanentSaarArchive(item.path) && !insideOrganizationRework(item.path)
    )
  ))
    queueCollision('PDF Compression', collision.pdf, collision.zip.path, collision.zip.filename);
  const collisionEvidenceByPath = new Map(
    scanResult.evidence.map(item => [scanPathKey(item.path), item])
  );
  for (const rejected of scanResult.rejected)
    if (rejected.path && rejected.ref && !collisionEvidenceByPath.has(scanPathKey(rejected.path)))
      collisionEvidenceByPath.set(scanPathKey(rejected.path), {
        id: rejected.path,
        path: rejected.path,
        filename: rejected.filename,
        ref: rejected.ref
      });
  const collisionPairs = collisionDrafts
      .map(draft => {
        const existing =
          collisionEvidenceByPath.get(scanPathKey(draft.targetPath)) ??
          (isPortableRoot(h)
            ? {
                id: draft.targetPath,
                path: draft.targetPath,
                filename: draft.targetFilename,
                ref: {
                  kind: 'portable' as const,
                  systemId: h.systemId,
                  path: draft.targetPath,
                  name: draft.targetFilename
                }
              }
            : undefined);
        if (!existing) {
          scanResult.rejected.push({
            filename: draft.incoming.filename,
            path: draft.incoming.path,
            ref: draft.incoming.ref,
            reason: `Collision review could not locate the existing destination ${draft.targetPath}. Both files remain unchanged.`
          });
          return;
        }
        const kind =
            allEvidenceKinds().find(
              value =>
                filenameMatchesKind(draft.targetFilename, value, systemId) ||
                filenameMatchesKind(draft.incoming.filename, value, systemId)
            ) ?? 'Evidence',
          identity =
            identityFromFilename(draft.targetFilename) ||
            identityFromFilename(draft.incoming.filename),
          organization = organizationFromFolderPath(draft.targetPath, h.name, identity),
          matchingUsers = identity
            ? sourceUsers.filter(
                user =>
                  identityKey(user.last, user.first) ===
                    identityKey(identity.last, identity.first) &&
                  user.organization.toUpperCase() === organization.toUpperCase()
              )
            : [];
        return {
          ...draft,
          existing,
          kind,
          userId: matchingUsers.length === 1 ? matchingUsers[0]?.id : undefined
        };
      })
      .filter(
        (
          item
        ): item is {
          stage: CollisionStage;
          incoming: ScannedEvidence;
          existing: ScannedEvidence;
          targetPath: string;
          targetFilename: string;
          targetFolder?: string;
          kind: string;
          userId: string | undefined;
        } => !!item
      ),
    collisionHashTargets = distinctByPath(
      collisionPairs.flatMap(item => [item.incoming, item.existing])
    ),
    collisionHashes = new Map<string, string>(),
    collisionHashErrors = new Map<string, string>();
  if (collisionHashTargets.length) {
    const hashResults = await mapWithConcurrency(
      collisionHashTargets,
      4,
      async item => {
        try {
          return { item, sha256: await hashPdfOnce(item, controller.signal) };
        } catch (error) {
          throwIfSyncCancelled(controller.signal);
          return {
            item,
            error: errorDetail(error, 'The PDF content could not be hashed for collision review.')
          };
        }
      },
      {
        signal: controller.signal,
        onCompleted: (completed, total, index) =>
          updateProcessing(
            'Classifying File Collisions',
            completed,
            total,
            collisionHashTargets[index]?.filename,
            'files'
          )
      }
    );
    for (const result of hashResults)
      if ('sha256' in result) collisionHashes.set(scanPathKey(result.item.path), result.sha256!);
      else
        collisionHashErrors.set(
          scanPathKey(result.item.path),
          result.error ?? 'The PDF content could not be hashed.'
        );
  }
  const collisionCandidates: CollisionCandidate[] = collisionPairs.map((item, index) => {
      const incomingSha256 = collisionHashes.get(scanPathKey(item.incoming.path)),
        existingSha256 = collisionHashes.get(scanPathKey(item.existing.path)),
        errors = [
          collisionHashErrors.get(scanPathKey(item.incoming.path)),
          collisionHashErrors.get(scanPathKey(item.existing.path))
        ].filter(Boolean);
      return {
        id: `collision:${index}:${scanPathKey(item.incoming.path)}`,
        stage: item.stage,
        classification: classifyEvidenceCollision(incomingSha256, existingSha256),
        kind: item.kind,
        userId: item.userId,
        incoming: item.incoming,
        existing: item.existing,
        targetPath: item.targetPath,
        targetFilename: item.targetFilename,
        targetFolder: item.targetFolder,
        incomingSha256,
        existingSha256,
        hashError: errors.join(' ') || undefined
      };
    }),
    collisionReviewPaths = new Set(
      collisionCandidates.flatMap(candidate => [
        scanPathKey(candidate.incoming.path),
        scanPathKey(candidate.existing.path)
      ])
    ),
    collisionIdentityScopes = new Set(
      collisionCandidates.flatMap(candidate => {
        const identity =
          identityFromFilename(candidate.targetFilename) ||
          identityFromFilename(candidate.incoming.filename);
        if (!identity) return [];
        const organization = organizationFromFolderPath(candidate.targetPath, h.name, identity);
        return [identityOrganizationKey(identity.last, identity.first, organization)];
      })
    );
  scanResult.rejected = scanResult.rejected.filter(
    item => !item.path || !collisionReviewPaths.has(scanPathKey(item.path))
  );
  return { collisionReviewPaths, collisionIdentityScopes, collisionCandidates };
}
