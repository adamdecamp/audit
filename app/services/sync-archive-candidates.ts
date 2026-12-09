import {
  type ArchiveCandidate,
  type ScannedEvidence,
  type SyncCandidate
} from '../application/tracker-workflow-types.ts';
import { type UserRecord } from '../domain/tracker-models.ts';
import {
  canonicalArtifactKind,
  filenameMatchesKind,
  identityFromFilename,
  identityKey,
  normalizeFilenameDate,
  organizationFrom,
  parseDate
} from '../lib/filename-utils.ts';
import {
  distinctByPath,
  selectSupersededEvidence,
  supersedingEvidenceApproval
} from '../lib/cleanup-utils.ts';
import {
  normalizeFilenameOrganization,
  organizationFromFolderPath
} from '../application/document-renamer-utils.ts';
import { newestArtifactFor, requiredKinds, statusFor } from '../application/user-status-utils.ts';

/**
 * The archive candidates a Sync proposes: older evidence for each user that newer evidence, or one of this Sync's
 * updates, replaces. Moved unchanged out of the Sync workflow.
 */
export function duplicateArchiveCandidates(
  usersToCheck: UserRecord[],
  evidence: ScannedEvidence[],
  updates: SyncCandidate[],
  mappedFolderName = ''
) {
  const archiveCandidates: ArchiveCandidate[] = [],
    evidenceByIdentity = new Map<string, ScannedEvidence[]>(),
    updateIds = new Map(
      updates.map(candidate => [
        `${candidate.userId}\0${candidate.kind}\0${candidate.filename.toUpperCase()}`,
        candidate.id
      ])
    );
  for (const item of evidence) {
    const identity = identityFromFilename(item.filename);
    if (!identity) continue;
    const key = identityKey(identity.last, identity.first),
      group = evidenceByIdentity.get(key);
    if (group) group.push(item);
    else evidenceByIdentity.set(key, [item]);
  }
  for (const user of usersToCheck) {
    const identityEvidence = (
      evidenceByIdentity.get(identityKey(user.last, user.first)) ?? []
    ).filter(
      item =>
        organizationFromFolderPath(item.path, mappedFolderName, {
          last: user.last,
          first: user.first
        }).toUpperCase() === user.organization.toUpperCase()
    );
    for (const kind of requiredKinds(user)) {
      const matches = identityEvidence.filter(
          item =>
            filenameMatchesKind(item.filename, kind, user.systemId) && !!parseDate(item.filename)
        ),
        selection = selectSupersededEvidence(
          matches,
          item => parseDate(item.filename),
          item => {
            const preview = {
              ...user,
              artifacts: [
                ...user.artifacts.filter(artifact => canonicalArtifactKind(artifact.kind) !== kind),
                { kind, filename: item.filename }
              ]
            };
            return statusFor(preview, kind) === 'Current';
          },
          item => item.path,
          item => {
            const date = normalizeFilenameDate(item.filename),
              folderOrganization = organizationFromFolderPath(
                item.path,
                mappedFolderName || organizationFrom(item.filename) || ''
              ),
              organization = normalizeFilenameOrganization(
                date?.normalized ?? item.filename,
                folderOrganization
              );
            return !date?.changed && !organization?.changed;
          }
        ),
        newest = selection.current;
      if (!newest) continue;
      const storedFilename = newestArtifactFor(user, kind)?.filename ?? '',
        approval = supersedingEvidenceApproval(
          storedFilename,
          newest.filename,
          updateIds.get(`${user.id}\0${kind}\0${newest.filename.toUpperCase()}`)
        );
      if (!approval) continue;
      for (const item of selection.superseded)
        archiveCandidates.push({
          id: `archive:${user.id}:${kind}:${item.id}`,
          userId: user.id,
          kind,
          filename: item.filename,
          path: item.path,
          currentFilename: newest.filename,
          requiresCandidateId: approval.requiresCandidateId,
          ref: item.ref
        });
    }
  }
  return distinctByPath(archiveCandidates);
}
