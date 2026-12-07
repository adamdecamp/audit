import type { SyncSessionContext } from './sync-session.ts';
import type {
  CollisionCandidate,
  CollisionStage,
  ScanRejection,
  ScannedEvidence,
  StorageRoot
} from '../application/tracker-workflow-types.ts';
import type { UserRecord } from '../domain/tracker-models.ts';
import {
  classifyEvidenceCollision,
  distinctByPath,
  findLoosePdfZipCollisions
} from '../lib/cleanup-utils.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { errorDetail } from '../lib/error-utils.ts';
import {
  allEvidenceKinds,
  evidenceFilenamePassesStorageGate,
  filenameMatchesKind,
  identityFromFilename,
  identityKey,
  identityOrganizationKey
} from '../lib/filename-utils.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import { insideOrganizationRework, insidePermanentSaarArchive } from './evidence-storage.ts';
import { isPortableRoot } from './storage-session.ts';
import { scanPathKey } from './system-storage.ts';

/** A collision Sync found while renaming or filing, waiting to be paired with the file already at its destination. */
export type CollisionDraft = {
  stage: CollisionStage;
  incoming: ScannedEvidence;
  targetPath: string;
  targetFilename: string;
  targetFolder?: string;
};

/** What the collision review stage uses from syncMapped. */
export type SyncCollisionInput = {
  collisionDrafts: CollisionDraft[];
  controller: AbortController;
  h: StorageRoot;
  hashPdfOnce: SyncSessionContext['hashPdfOnce'];
  queueCollision: (
    stage: CollisionStage,
    incoming: ScannedEvidence,
    targetPath: string,
    targetFilename: string,
    targetFolder?: string
  ) => void;
  scanResult: { evidence: ScannedEvidence[]; rejected: ScanRejection[] };
  sourceUsers: UserRecord[];
  systemId: string;
  updateProcessing: SyncSessionContext['updateProcessing'];
};

/**
 * Sync's collision review: pairs each queued collision with the file already at its destination, hashes both to
 * classify it, and takes the paired files out of the rejections. REWORK corrections that could not be filed are
 * rejected with the reason. Moved unchanged from syncMapped.
 */
export async function reviewSyncCollisions(input: SyncCollisionInput) {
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
          userId: matchingUsers.length === 1 ? matchingUsers[0].id : undefined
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
            collisionHashTargets[index].filename,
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
  const rejectedKeys = new Set(
    scanResult.rejected.map(item => scanPathKey(item.path ?? item.filename))
  );
  for (const item of scanResult.evidence.filter(
    item => insideOrganizationRework(item.path) && !collisionReviewPaths.has(scanPathKey(item.path))
  ))
    if (!rejectedKeys.has(scanPathKey(item.path))) {
      const folderOrganization = organizationFromFolderPath(
          item.path,
          h.name,
          identityFromFilename(item.filename)
        ),
        reason = evidenceFilenamePassesStorageGate(item.filename, folderOrganization, systemId)
          ? 'The corrected evidence keeps its REWORK marker because it could not be filed during this Sync.'
          : 'The corrected evidence keeps its REWORK marker because it does not pass the strict canonical filename gate.';
      scanResult.rejected.push({
        filename: item.filename,
        path: item.path,
        reason: `REWORK correction not filed: ${reason}`
      });
      rejectedKeys.add(scanPathKey(item.path));
    }
  return { collisionCandidates, collisionIdentityScopes };
}
