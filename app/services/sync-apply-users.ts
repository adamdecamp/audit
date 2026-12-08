import { scanPathKey } from './system-storage.ts';
import { approvedNewUserRecord } from '../application/sync-review-utils.ts';
import { currentActor } from './storage-session.ts';
import type { Artifact, ChangeRecord } from '../domain/tracker-models.ts';
import { derivedAffiliatedOrganizations } from '../lib/affiliated-organization-utils.ts';
import { mergeExtractionProvenance } from '../application/extraction-provenance.ts';
import { canonicalArtifactKind } from '../lib/filename-utils.ts';
import type {
  ArchiveCandidate,
  PendingSync,
  ReworkCandidate,
  SyncCandidate,
  SyncNewUser
} from '../application/tracker-workflow-types.ts';

/** What updateVerifiedSyncUsers uses from applyVerifiedSync. */
export type UpdateVerifiedSyncUsersInput = {
  archivedIds: Set<string>;
  byUser: Map<string, SyncCandidate[]>;
  collisionWinners: Map<
    string,
    { kind: string; filename: string; path: string; incoming: boolean }
  >;
  compressionNames: Map<string, string>;
  compressionResults: Map<string, { filename: string; path: string }>;
  newDiscoveries: SyncNewUser[];
  pendingSync: PendingSync;
  reworkedIds: Set<string>;
  selectedArchives: ArchiveCandidate[];
  selectedRework: ReworkCandidate[];
};

/**
 * Verified Sync's user records: works out which archives and Rework succeeded and builds the user records they,
 * the confirmed matches and the new users change. Moved unchanged from applyVerifiedSync.
 */
export function updateVerifiedSyncUsers(input: UpdateVerifiedSyncUsersInput) {
  const {
    archivedIds,
    byUser,
    collisionWinners,
    compressionNames,
    compressionResults,
    newDiscoveries,
    pendingSync,
    reworkedIds,
    selectedArchives,
    selectedRework
  } = input;
  const successfulArchives = selectedArchives.filter(candidate => archivedIds.has(candidate.id)),
    successfulRework = selectedRework.filter(candidate => reworkedIds.has(candidate.id)),
    reworkedPathKeys = new Set(successfulRework.map(candidate => scanPathKey(candidate.path))),
    baseUsers = [
      ...pendingSync.users,
      ...newDiscoveries.map(item =>
        approvedNewUserRecord(
          item.record,
          pendingSync.users.map(user => user.organization)
        )
      )
    ].map(user => {
      const removed = user.artifacts.filter(
        artifact => artifact.path && reworkedPathKeys.has(scanPathKey(artifact.path))
      );
      return {
        ...user,
        artifacts: user.artifacts
          .filter(artifact => !artifact.path || !reworkedPathKeys.has(scanPathKey(artifact.path)))
          .map(artifact => {
            const compressedResult = artifact.path
              ? compressionResults.get(scanPathKey(artifact.path))
              : undefined;
            return {
              ...artifact,
              filename:
                compressedResult?.filename ??
                compressionNames.get(artifact.filename) ??
                artifact.filename,
              path: compressedResult?.path ?? artifact.path
            };
          }),
        changes: removed.length
          ? [
              ...(user.changes ?? []),
              {
                timestamp: new Date().toISOString(),
                actor: currentActor(),
                action: 'Mark Invalid Evidence REWORK',
                description: `Removed ${removed.length} evidence association${removed.length === 1 ? '' : 's'} after the source was marked REWORK, or extracted to a REWORK PDF, for correction.`,
                rolesBefore: [...user.roles],
                rolesAfter: [...user.roles],
                files: removed.map(artifact => artifact.filename)
              }
            ]
          : user.changes
      };
    }),
    touchedArtifactKeys = new Set<string>();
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
  return {
    reworkedPathKeys,
    structuralUsers,
    successfulArchives,
    successfulRework,
    touchedArtifactKeys
  };
}
