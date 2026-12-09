import {
  type CollisionCandidate,
  type CollisionResolution,
  type PendingSync
} from '../application/tracker-workflow-types.ts';
import { resolveEvidenceCollision } from './evidence-storage.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import { appendAudits, reportOperationalError } from './storage-session.ts';
import { warnAuditFailure, withStorageMutationTimeout } from './system-storage.ts';

import { type UpdateProcessing } from './sync-phase-types.ts';

/** What the collision step reads from the Sync review being applied. */
export type ResolveApprovedCollisionsInput = {
  actionTotal: number;
  collisionChoices: Map<string, CollisionResolution['keep']>;
  pendingSync: PendingSync;
  processedActions: number;
  selectedCollisions: CollisionCandidate[];
  updateProcessing: UpdateProcessing;
};

/**
 * Applying a Sync review: keeps the file the operator chose for each approved collision and records which
 * artifact won. Moved unchanged out of applyVerifiedSync; it returns the updated action count.
 */
export async function resolveApprovedCollisions(input: ResolveApprovedCollisionsInput) {
  const { actionTotal, collisionChoices, pendingSync, selectedCollisions, updateProcessing } =
    input;
  let { processedActions } = input;
  const collisionResolvedIds = new Set<string>(),
    collisionFailures: string[] = [],
    collisionAudits: string[] = [],
    collisionWinners = new Map<
      string,
      { kind: string; filename: string; path: string; incoming: boolean }
    >(),
    collisionEvidenceResults = new Map<string, { filename: string; path: string }>();
  for (const candidate of selectedCollisions) {
    const keep = collisionChoices.get(candidate.id)!;
    try {
      const result = await withStorageMutationTimeout(
        `Resolving collision for ${candidate.incoming.filename}`,
        () => resolveEvidenceCollision(pendingSync.handle, candidate, keep)
      );
      collisionResolvedIds.add(candidate.id);
      collisionEvidenceResults.set(candidate.id, {
        filename: result.winnerFilename,
        path: result.winnerPath
      });
      if (candidate.userId)
        collisionWinners.set(`${candidate.userId}:${candidate.kind}`, {
          kind: candidate.kind,
          filename: result.winnerFilename,
          path: result.winnerPath,
          incoming: keep === 'incoming'
        });
      collisionAudits.push(
        `RESOLVE EVIDENCE COLLISION: ${candidate.classification}; ${candidate.incoming.path} and ${candidate.existing.path}; operator kept ${keep === 'incoming' ? 'incoming' : 'already organized'} file ${result.winnerPath}; other copy archived to ${result.archived}; incoming PDF SHA-256 ${candidate.incomingSha256 ?? 'unavailable'}; organized PDF SHA-256 ${candidate.existingSha256 ?? 'unavailable'}`
      );
      if (result.followUpError)
        collisionFailures.push(`${candidate.incoming.filename}: ${result.followUpError}`);
    } catch (error) {
      if (error instanceof SessionLeaseLostError) throw error;
      const reported = await reportOperationalError(
        `Collision cleanup could not resolve ${candidate.incoming.filename}.`,
        error,
        pendingSync.systemId,
        { fallback: 'Both collision files remain preserved for review.' }
      );
      collisionFailures.push(`${candidate.incoming.filename}: ${reported.detail}`);
    } finally {
      processedActions++;
      updateProcessing(
        'Resolving File Collisions',
        processedActions,
        actionTotal,
        candidate.incoming.filename
      );
    }
  }
  if (collisionAudits.length)
    warnAuditFailure(await appendAudits(collisionAudits, pendingSync.systemId));
  return {
    processedActions,
    collisionWinners,
    collisionEvidenceResults,
    collisionResolvedIds,
    collisionFailures
  };
}
