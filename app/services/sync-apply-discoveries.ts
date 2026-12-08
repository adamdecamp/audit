import { applyConfirmedUserMatches } from '../application/sync-user-match-application.ts';
import { validEmail } from './page-helpers.ts';
import { relabelUserArtifacts, resolveEvidenceCollision } from './evidence-storage.ts';
import { warnAuditFailure, withStorageMutationTimeout } from './system-storage.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import { appendAudits, reportOperationalError } from './storage-session.ts';
import type { SyncSessionContext } from './sync-session.ts';
import type {
  CollisionCandidate,
  PendingSync,
  SyncCandidate,
  SyncNewUser
} from '../application/tracker-workflow-types.ts';

/** What applyDiscoveriesAndCollisions uses from applyVerifiedSync. */
export type ApplyDiscoveriesAndCollisionsInput = {
  actionTotal: number;
  byUser: Map<string, SyncCandidate[]>;
  collisionChoices: Map<string, 'existing' | 'incoming'>;
  matchedDiscoveries: SyncNewUser[];
  pendingSync: PendingSync;
  processedActions: number;
  selectedCollisions: CollisionCandidate[];
  updateProcessing: SyncSessionContext['updateProcessing'];
};

/**
 * Verified Sync's first stage: applies the matched discoveries, then the chosen collision resolutions, and records
 * their audits. Moved unchanged from applyVerifiedSync.
 */
export async function applyDiscoveriesAndCollisions(input: ApplyDiscoveriesAndCollisionsInput) {
  const {
    actionTotal,
    byUser,
    collisionChoices,
    matchedDiscoveries,
    pendingSync,
    selectedCollisions,
    updateProcessing
  } = input;
  let { processedActions } = input;
  const matchedResult = await applyConfirmedUserMatches({
      items: matchedDiscoveries,
      users: pendingSync.users,
      emailAccepted: validEmail,
      relabel: (previous, next) => relabelUserArtifacts(pendingSync.handle, previous, next),
      onProgress: (item, target) => {
        processedActions++;
        updateProcessing(
          'Matching Users',
          processedActions,
          actionTotal,
          target
            ? `Matched User Profile: ${target.last}, ${target.first} · ${target.organization} · ${target.email || 'Official Email Missing'}`
            : item.source,
          'identities'
        );
      }
    }),
    matchedDiscoveryFailures = matchedResult.failures,
    matchedDiscoveryRemaining = matchedResult.remaining,
    matchedEvidenceMoves = matchedResult.moves;
  for (const candidate of matchedResult.candidates) {
    const matches = byUser.get(candidate.userId);
    if (matches) matches.push(candidate);
    else byUser.set(candidate.userId, [candidate]);
  }
  for (const [userId, matches] of byUser) {
    const organizations = new Set(
      matches.map(match => match.organization).filter((value): value is string => !!value)
    );
    if (organizations.size > 1) {
      const user = pendingSync.users.find(item => item.id === userId);
      throw new Error(
        `Conflicting organization tags were selected for ${user?.last}, ${user?.first}. Deselect the incorrect filename before applying.`
      );
    }
  }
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
    collisionEvidenceResults,
    collisionFailures,
    collisionResolvedIds,
    collisionWinners,
    matchedDiscoveryFailures,
    matchedDiscoveryRemaining,
    matchedEvidenceMoves,
    matchedResult,
    processedActions
  };
}
