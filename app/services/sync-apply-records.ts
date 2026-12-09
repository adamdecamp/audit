import {
  type ArchiveCandidate,
  type PendingSync,
  type SyncCandidate,
  type SyncNewUser
} from '../application/tracker-workflow-types.ts';
import { type Artifact, type ChangeRecord, type UserRecord } from '../domain/tracker-models.ts';
import { canonicalArtifactKind } from '../lib/filename-utils.ts';
import { currentActor } from './storage-session.ts';
import { scanPathKey } from './system-storage.ts';
import { derivedAffiliatedOrganizations } from '../lib/affiliated-organization-utils.ts';
import { mergeExtractionProvenance } from '../application/extraction-provenance.ts';

/** What the record step reads from the Sync review being applied. */
export type ApplySyncReviewToUsersInput = {
  baseUsers: UserRecord[];
  byUser: Map<string, SyncCandidate[]>;
  collisionWinners: Map<
    string,
    { kind: string; filename: string; path: string; incoming: boolean }
  >;
  compressionNames: Map<string, string>;
  compressionResults: Map<string, { filename: string; path: string }>;
  newDiscoveries: SyncNewUser[];
  pendingSync: PendingSync;
  successfulArchives: ArchiveCandidate[];
  touchedArtifactKeys: Set<string>;
};

/**
 * Applies the approved updates, new users, compressions, and collision choices of a Sync review to the user
 * records, and marks which artifacts changed so their provenance is verified. Moved unchanged out of
 * applyVerifiedSync.
 */
export function applySyncReviewToUsers(input: ApplySyncReviewToUsersInput) {
  const {
    baseUsers,
    byUser,
    collisionWinners,
    compressionNames,
    compressionResults,
    newDiscoveries,
    pendingSync,
    successfulArchives,
    touchedArtifactKeys
  } = input;
  for (const [userId, matches] of byUser)
    for (const match of matches) touchedArtifactKeys.add(`${userId}:${match.kind}`);
  for (const item of newDiscoveries)
    for (const artifact of item.record.artifacts)
      touchedArtifactKeys.add(`${item.record.id}:${artifact.kind}`);
  for (const user of pendingSync.users)
    for (const artifact of user.artifacts)
      if (compressionNames.has(artifact.filename))
        touchedArtifactKeys.add(`${user.id}:${artifact.kind}`);
  for (const key of collisionWinners.keys()) touchedArtifactKeys.add(key);
  const structuralUsers = baseUsers.map(user => {
    const matches = byUser.get(user.id) ?? [],
      replacements = new Map<string, Artifact>(
        matches.map(match => {
          const compressedResult = compressionResults.get(scanPathKey(match.path));
          return [
            match.kind,
            {
              kind: match.kind,
              filename: compressedResult?.filename ?? match.filename,
              path: compressedResult?.path ?? match.path
            }
          ];
        })
      ),
      organization = matches.find(match => match.organization)?.organization ?? user.organization,
      email = matches.find(match => match.email)?.email ?? user.email,
      affiliatedOrganizations =
        matches.find(match => match.affiliatedOrganizations)?.affiliatedOrganizations ??
        derivedAffiliatedOrganizations({ ...user, organization, email }),
      extractionProvenance = matches.reduce(
        (current, match) =>
          match.extractionProvenance
            ? mergeExtractionProvenance(current, match.extractionProvenance)
            : current,
        user.extractionProvenance
      ),
      archivedForUser = successfulArchives.filter(
        candidate =>
          candidate.userId === user.id && candidate.filename !== candidate.currentFilename
      ),
      collisionReplacements = Array.from(collisionWinners.entries()).filter(([key]) =>
        key.startsWith(`${user.id}:`)
      );
    for (const [, winner] of collisionReplacements)
      replacements.set(winner.kind, {
        kind: winner.kind,
        filename: winner.filename,
        path: winner.path
      });
    const collisionChanges = collisionReplacements.map(([, winner]): ChangeRecord => ({
      timestamp: new Date().toISOString(),
      actor: currentActor(),
      action: 'Resolve evidence filename collision',
      description: `The operator selected ${winner.incoming ? 'the incoming' : 'the already organized'} ${winner.kind} file as authoritative.`,
      rolesBefore: [...user.roles],
      rolesAfter: [...user.roles],
      files: [winner.filename]
    }));
    return {
      ...user,
      organization,
      email,
      affiliatedOrganizations,
      extractionProvenance,
      artifacts: [
        ...user.artifacts.filter(
          artifact =>
            !replacements.has(canonicalArtifactKind(artifact.kind)) &&
            !archivedForUser.some(
              candidate =>
                candidate.kind === canonicalArtifactKind(artifact.kind) &&
                candidate.filename === artifact.filename
            )
        ),
        ...replacements.values()
      ],
      changes: [...(user.changes ?? []), ...collisionChanges]
    };
  });
  return { structuralUsers };
}
