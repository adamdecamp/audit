import {
  type DisabledStatusUpdate,
  type IdentityConflict,
  type ReactivationCandidate,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import { type ChangeRecord, type UserRecord } from '../domain/tracker-models.ts';
import { insideOrganizationRework, insidePermanentSaarArchive } from './evidence-storage.ts';
import {
  disabledSaarFilename,
  evidenceFilenamePassesStorageGate,
  filenameMatchesKind,
  identityFromFilename,
  validateNewUserSaarFilename,
  futureEvidenceDate
} from '../lib/filename-utils.ts';
import { currentActor } from './storage-session.ts';
import {
  newestSaarAccountState,
  shouldDisableUserFromSaarState
} from '../application/workflow-utils.ts';
import { scanPathKey } from './system-storage.ts';
import {
  insideArchiveTree,
  organizationFromFolderPath
} from '../application/document-renamer-utils.ts';
import { indexEvidenceByIdentity } from '../lib/evidence-match-utils.ts';

import { type SaarAccountFile, type SyncScanResult } from './sync-phase-types.ts';
import { identityOrganizationKey } from './sync-identity.ts';

/** What the identity step reads from the Sync in progress. */
export type GroupSyncIdentitiesInput = {
  collisionReviewPaths: Set<string>;
  h: StorageRoot;
  invalidZipPaths: Set<string>;
  normalizationCollisionPaths: Set<string>;
  organizationFailurePaths: Set<string>;
  scanResult: SyncScanResult;
  sourceUsers: UserRecord[];
  systemId: string;
};

/**
 * The Sync's identity step: settles which scanned evidence is active, picks one SAAR per account, groups existing
 * users by identity and email to find conflicts, and marks disabled users whose SAAR shows them active again.
 * Moved unchanged out of syncMapped; it returns the updated source users.
 */
export function groupSyncIdentities(input: GroupSyncIdentitiesInput) {
  const {
    collisionReviewPaths,
    h,
    invalidZipPaths,
    normalizationCollisionPaths,
    organizationFailurePaths,
    scanResult,
    systemId
  } = input;
  let { sourceUsers } = input;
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
        futureDate = futureEvidenceDate(item.filename),
        reason = evidenceFilenamePassesStorageGate(item.filename, folderOrganization, systemId)
          ? 'The corrected evidence keeps its REWORK marker because it could not be filed during this Sync.'
          : futureDate
            ? `The corrected evidence keeps its REWORK marker because its filename's date (${futureDate}) is in the future.`
            : 'The corrected evidence keeps its REWORK marker because it does not pass the strict canonical filename gate.';
      scanResult.rejected.push({
        filename: item.filename,
        path: item.path,
        reason: `REWORK correction not filed: ${reason}`
      });
      rejectedKeys.add(scanPathKey(item.path));
    }
  const activeEvidence = scanResult.evidence.filter(
      item =>
        !insidePermanentSaarArchive(item.path) &&
        !insideOrganizationRework(item.path) &&
        !invalidZipPaths.has(scanPathKey(item.path)) &&
        !organizationFailurePaths.has(scanPathKey(item.path)) &&
        !normalizationCollisionPaths.has(item.path.replaceAll('\\', '/').toUpperCase()) &&
        evidenceFilenamePassesStorageGate(
          item.filename,
          organizationFromFolderPath(item.path, h.name, identityFromFilename(item.filename)),
          systemId
        )
    ),
    encryptedFilenameOverrideCount = activeEvidence.filter(item => item.encryptedPdf).length,
    files = activeEvidence.map(item => item.filename),
    evidenceByIdentity = indexEvidenceByIdentity(activeEvidence);
  const saarAccountGroups = new Map<string, SaarAccountFile[]>();
  for (const evidence of scanResult.evidence) {
    if (
      insideArchiveTree(evidence.path) ||
      insidePermanentSaarArchive(evidence.path) ||
      insideOrganizationRework(evidence.path) ||
      !filenameMatchesKind(evidence.filename, 'SAAR')
    )
      continue;
    const identity = identityFromFilename(evidence.filename),
      folderOrganization = organizationFromFolderPath(evidence.path, h.name, identity);
    if (
      !insidePermanentSaarArchive(evidence.path) &&
      !evidenceFilenamePassesStorageGate(evidence.filename, folderOrganization, systemId)
    )
      continue;
    const validation = validateNewUserSaarFilename(evidence.filename, {
      organization: folderOrganization,
      allowDisabled: true
    });
    if (!validation.valid) continue;
    const candidate = {
        evidence,
        filename: evidence.filename,
        ...validation,
        organization: folderOrganization || validation.organization
      },
      key = identityOrganizationKey(
        validation.identity.last,
        validation.identity.first,
        candidate.organization
      ),
      group = saarAccountGroups.get(key);
    if (group) group.push(candidate);
    else saarAccountGroups.set(key, [candidate]);
  }
  const saarAccountSelections = new Map<string, SaarAccountFile>(),
    saarAccountConflicts: IdentityConflict[] = [];
  for (const [key, group] of saarAccountGroups) {
    const organizations = new Set(group.map(item => item.organization.toUpperCase()));
    if (organizations.size > 1) {
      saarAccountConflicts.push({
        identity: key,
        detail:
          'SAAR history for this identity appears in more than one organization. Automatic disabled-account matching is blocked until an operator reconciles the identity.',
        files: group.map(item => item.evidence.path)
      });
      continue;
    }
    const state = newestSaarAccountState(group.map(item => item.filename)),
      selected =
        state &&
        group.find(
          item =>
            item.filename === state.filename &&
            disabledSaarFilename(item.filename) === state.disabled
        );
    if (selected) saarAccountSelections.set(key, selected);
  }
  const sourceIdentityCounts = new Map<string, number>(),
    sourceEmailCounts = new Map<string, number>();
  for (const user of sourceUsers) {
    const key = identityOrganizationKey(user.last, user.first, user.organization),
      email = user.email.trim().toUpperCase();
    sourceIdentityCounts.set(key, (sourceIdentityCounts.get(key) ?? 0) + 1);
    if (email) sourceEmailCounts.set(email, (sourceEmailCounts.get(email) ?? 0) + 1);
  }
  const disabledStatusUpdates: DisabledStatusUpdate[] = [],
    reactivationCandidates: ReactivationCandidate[] = [];
  sourceUsers = sourceUsers.map(user => {
    const key = identityOrganizationKey(user.last, user.first, user.organization),
      email = user.email.trim().toUpperCase(),
      selected = saarAccountSelections.get(key),
      state =
        selected && newestSaarAccountState(saarAccountGroups.get(key)!.map(item => item.filename));
    if (
      sourceIdentityCounts.get(key) !== 1 ||
      (email && sourceEmailCounts.get(email) !== 1) ||
      !selected ||
      !shouldDisableUserFromSaarState(user.disabled, state)
    )
      return user;
    disabledStatusUpdates.push({
      userId: user.id,
      filename: selected.filename,
      userLabel: `${user.last}, ${user.first}`
    });
    const change: ChangeRecord = {
      timestamp: new Date().toISOString(),
      actor: currentActor(),
      action: 'Disable user from newest SAAR status',
      description: `The newest dated SAAR is marked DISABLED: ${selected.filename}`,
      rolesBefore: [...user.roles],
      rolesAfter: [...user.roles],
      files: [selected.filename]
    };
    return { ...user, disabled: true, changes: [...(user.changes ?? []), change] };
  });
  const existingIdentityGroups = new Map<string, UserRecord[]>(),
    sourceUsersById = new Map(sourceUsers.map(user => [user.id, user]));
  for (const user of sourceUsers) {
    const key = identityOrganizationKey(user.last, user.first, user.organization),
      group = existingIdentityGroups.get(key);
    if (group) group.push(user);
    else existingIdentityGroups.set(key, [user]);
  }
  const existingEmailGroups = new Map<string, UserRecord[]>();
  for (const user of sourceUsers) {
    const email = user.email.trim().toUpperCase();
    if (!email) continue;
    const group = existingEmailGroups.get(email);
    if (group) group.push(user);
    else existingEmailGroups.set(email, [user]);
  }
  const duplicateIdentityGroups = Array.from(existingIdentityGroups.entries()).filter(
      ([, group]) => group.length > 1
    ),
    duplicateEmailGroups = Array.from(existingEmailGroups.entries()).filter(
      ([, group]) => group.length > 1
    ),
    conflictingIdentityScopes = new Set([
      ...duplicateIdentityGroups.map(([key]) => key),
      ...duplicateEmailGroups.flatMap(([, group]) =>
        group.map(user => identityOrganizationKey(user.last, user.first, user.organization))
      )
    ]),
    identityConflicts: IdentityConflict[] = [
      ...saarAccountConflicts,
      // Each duplicate group holds more than one user (filtered above), so `first` is always there.
      ...duplicateIdentityGroups.flatMap(([, group]) => {
        const [first] = group;
        return first
          ? [
              {
                identity: `${first.last}, ${first.first} · ${first.organization}`,
                detail: `${group.length} User Directory records share this Last Name, First Name, and Organization. Automatic evidence matching is blocked until the records are reconciled.`,
                files: group.map(
                  user =>
                    `${user.last}, ${user.first} · ${user.organization} · ${user.email} · ${user.disabled ? 'Disabled' : 'Active'}`
                )
              }
            ]
          : [];
      }),
      ...duplicateEmailGroups.map(([email, group]) => ({
        identity: email,
        detail:
          group.some(user => user.disabled) !== group.every(user => user.disabled)
            ? 'The same Official Email is assigned to both Active and Disabled User Directory records. Account status is mutually exclusive, and Sync will not change either record until an operator resolves the conflict.'
            : 'The same Official Email is assigned to multiple User Directory records. Official Email deconfliction blocked automatic matching.',
        files: group.map(
          user =>
            `${user.last}, ${user.first} · ${user.organization} · ${user.disabled ? 'Disabled' : 'Active'}`
        )
      }))
    ];
  return {
    sourceUsers,
    activeEvidence,
    conflictingIdentityScopes,
    evidenceByIdentity,
    existingEmailGroups,
    existingIdentityGroups,
    identityConflicts,
    reactivationCandidates,
    saarAccountSelections,
    files,
    saarAccountGroups,
    sourceUsersById,
    disabledStatusUpdates,
    encryptedFilenameOverrideCount
  };
}
