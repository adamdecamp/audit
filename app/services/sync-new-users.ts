import {
  type CollisionCandidate,
  type IdentityConflict,
  type ReworkCandidate,
  type ScannedEvidence,
  type StorageRoot,
  type SyncCandidate,
  type SyncNewUser
} from '../application/tracker-workflow-types.ts';
import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import { insideOrganizationRework, insidePermanentSaarArchive } from './evidence-storage.ts';
import { type SaarReadResult } from '../application/saar-reader.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import {
  allEvidenceKinds,
  fileTokens,
  filenameIdentityMatches,
  filenameMatchesKind,
  identityFromFilename,
  looksLikeEvidenceFilename,
  pdfFilenameNeedsRework,
  futureEvidenceDate
} from '../lib/filename-utils.ts';
import { currentActor } from './storage-session.ts';
import {
  newestSaarAccountState,
  proposedNewUserArtifacts,
  sameYearSupportingEvidenceEligible
} from '../application/workflow-utils.ts';
import { distinctByPath } from '../lib/cleanup-utils.ts';
import { scanPathKey } from './system-storage.ts';
import { complianceTimeZoneFor } from '../lib/compliance-time-zone.ts';
import {
  derivedAffiliatedOrganizations,
  normalizeAffiliatedOrganizations,
  withSaarDesignationAffiliation
} from '../lib/affiliated-organization-utils.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import {
  filenameExtractionProvenance,
  saarExtractionProvenance
} from '../application/extraction-provenance.ts';
import { newestMatch, requiredKinds } from '../application/user-status-utils.ts';
import { normalizePrivilegedTypes } from '../lib/privileged-type-utils.ts';
import { possibleExistingUserMatches } from '../application/user-match-service.ts';
import { saarEmailAdmission } from '../lib/saar-ingest-utils.ts';
import { uid } from './page-helpers.ts';

import { type SyncSessionContext } from './sync-session.ts';
import {
  type SaarAccountFile,
  type SyncScanResult,
  type UpdateProcessing
} from './sync-phase-types.ts';
import { identityOrganizationKey } from './sync-identity.ts';
import { duplicateArchiveCandidates } from './sync-archive-candidates.ts';

/** What the new-user step reads from the Sync in progress. */
export type ProposeSyncNewUsersInput = {
  activeEvidence: ScannedEvidence[];
  candidates: SyncCandidate[];
  collisionCandidates: CollisionCandidate[];
  collisionIdentityScopes: Set<string>;
  conflictingIdentityScopes: Set<string>;
  controller: AbortController;
  existingEmailGroups: Map<string, UserRecord[]>;
  existingIdentityScopes: Set<string>;
  files: string[];
  formMatchedSources: Set<string>;
  h: StorageRoot;
  identityConflicts: IdentityConflict[];
  /** Files another program held open during Sync's renames; they wait for the next Sync. */
  inUsePaths: Set<string>;
  invalidZipCorrections: ReworkCandidate[];
  newUserCorrections: { evidence: ScannedEvidence; reason: string }[];
  normalizationCollisionPaths: Set<string>;
  readSaarOnce: SyncSessionContext['readSaarOnce'];
  saarAccountGroups: Map<string, SaarAccountFile[]>;
  saarAccountSelections: Map<string, SaarAccountFile>;
  saarGroups: Map<string, SaarAccountFile[]>;
  saarReads: Map<string, SaarReadResult>;
  scanResult: SyncScanResult;
  sourceSystem: SystemRecord;
  sourceUsers: UserRecord[];
  syncKinds: string[];
  systemId: string;
  updateProcessing: UpdateProcessing;
};

/**
 * The Sync's new-user step: groups SAARs that match no existing user into proposed new users with their
 * supporting evidence, and collects the archive, Rework, and unmatched files the review shows. Moved unchanged
 * out of syncMapped.
 */
export async function proposeSyncNewUsers(input: ProposeSyncNewUsersInput) {
  const {
    activeEvidence,
    candidates,
    collisionCandidates,
    collisionIdentityScopes,
    conflictingIdentityScopes,
    controller,
    existingEmailGroups,
    existingIdentityScopes,
    files,
    formMatchedSources,
    h,
    identityConflicts,
    inUsePaths,
    invalidZipCorrections,
    newUserCorrections,
    normalizationCollisionPaths,
    readSaarOnce,
    saarAccountGroups,
    saarAccountSelections,
    saarGroups,
    saarReads,
    scanResult,
    sourceSystem,
    sourceUsers,
    syncKinds,
    systemId,
    updateProcessing
  } = input;
  const newUsers: SyncNewUser[] = [];
  updateProcessing('Validating New-User SAARs', 0, saarGroups.size, undefined, 'SAARs');
  let groupIndex = 0;
  for (const [key, saarFiles] of saarGroups) {
    throwIfSyncCancelled(controller.signal);
    groupIndex++;
    updateProcessing(
      'Validating New-User SAARs',
      groupIndex,
      saarGroups.size,
      `${newUsers.length} proposed new user${newUsers.length === 1 ? '' : 's'} passed validation.`,
      'SAARs'
    );
    if (existingIdentityScopes.has(key) || collisionIdentityScopes.has(key)) continue;
    if (
      newestSaarAccountState(saarAccountGroups.get(key)?.map(item => item.filename) ?? [])?.disabled
    )
      continue;
    const organizations = new Set(saarFiles.map(item => item.organization.toUpperCase())),
      roles = new Set(
        saarFiles.map(
          item =>
            `${item.role}:${item.privilegedTypes
              .map(type => type.toUpperCase())
              .sort()
              .join(',')}`
        )
      );
    if (organizations.size > 1 || roles.size > 1) {
      identityConflicts.push({
        identity: key,
        detail:
          'Multiple new-user SAAR files contain conflicting organizations, roles, or privileged types. No user record was proposed.',
        files: saarFiles.map(item => item.filename)
      });
      continue;
    }
    const selected = newestMatch(saarFiles, 'SAAR', item => item.filename);
    if (!selected) continue;
    const source = selected.filename,
      cachedEmailResult = saarReads.get(selected.evidence.id),
      emailResult =
        cachedEmailResult?.email || cachedEmailResult?.emailRecoveryAttempted
          ? cachedEmailResult
          : await readSaarOnce(selected.evidence, controller.signal, true);
    saarReads.set(selected.evidence.id, emailResult);
    const emailAdmission = saarEmailAdmission(emailResult);
    if (!emailAdmission.allowed) {
      newUserCorrections.push({ evidence: selected.evidence, reason: emailAdmission.reason });
      continue;
    }
    const officialEmail = emailAdmission.email.toUpperCase(),
      emailMatches = officialEmail ? (existingEmailGroups.get(officialEmail) ?? []) : [];
    if (emailMatches.length) {
      const statusConflict = emailMatches.some(user => user.disabled),
        identityConflict = emailMatches.some(
          user => identityOrganizationKey(user.last, user.first, user.organization) !== key
        );
      identityConflicts.push({
        identity: emailAdmission.email,
        detail: statusConflict
          ? 'This SAAR Official Email belongs to a Disabled User Directory record. Sync will not create an Active record or re-enable the disabled account automatically.'
          : identityConflict
            ? 'This SAAR Official Email belongs to a different User Directory identity. Official Email deconfliction blocked automatic user creation.'
            : 'This SAAR Official Email already belongs to a User Directory record. Automatic duplicate creation was blocked.',
        files: [
          selected.filename,
          ...emailMatches.map(
            user =>
              `${user.last}, ${user.first} · ${user.organization} · ${user.disabled ? 'Disabled' : 'Active'}`
          )
        ]
      });
      continue;
    }
    const formAffiliations = normalizeAffiliatedOrganizations([
        emailResult.organization ?? ''
      ]).filter(value => value.toUpperCase() !== selected.organization.toUpperCase()),
      detectedAffiliations = emailResult.designation
        ? withSaarDesignationAffiliation(formAffiliations, emailResult.designation)
        : derivedAffiliatedOrganizations({
            organization: selected.organization,
            email: emailAdmission.email,
            affiliatedOrganizations: formAffiliations
          }),
      record: UserRecord = {
        id: uid(),
        systemId: sourceSystem.id,
        organization: selected.organization,
        affiliatedOrganizations: detectedAffiliations,
        last: selected.identity.last,
        first: selected.identity.first,
        middle: emailResult.identity?.middle ?? '',
        email: emailAdmission.email,
        disabled: false,
        roles: [selected.role],
        privilegedUsernames: [],
        privilegedTypes: normalizePrivilegedTypes(selected.privilegedTypes),
        artifacts: [],
        extractionProvenance: saarExtractionProvenance(
          emailResult,
          selected.filename,
          selected.organization
        )
      };
    record.artifacts = proposedNewUserArtifacts(files, record, requiredKinds(record), source).map(
      artifact => {
        const matches = activeEvidence.filter(
          item =>
            item.filename.toUpperCase() === artifact.filename.toUpperCase() &&
            organizationFromFolderPath(
              item.path,
              h.name,
              identityFromFilename(item.filename)
            ).toUpperCase() === record.organization.toUpperCase()
        );
        const [only] = matches;
        return matches.length === 1 && only ? { ...artifact, path: only.path } : artifact;
      }
    );
    newUsers.push({
      id: record.id,
      record,
      source,
      emailRequired: !emailAdmission.missingOfficialEmail,
      missingOfficialEmail: emailAdmission.missingOfficialEmail,
      encryptedFilenameOverride: !!emailResult.encryptedFilenameOverride
    });
    updateProcessing(
      'Validating New-User SAARs',
      groupIndex,
      saarGroups.size,
      `${newUsers.length} proposed new user${newUsers.length === 1 ? '' : 's'} passed validation.`,
      'SAARs'
    );
  }
  for (const [key, selected] of saarAccountSelections) {
    const state = newestSaarAccountState(saarAccountGroups.get(key)!.map(item => item.filename));
    if (
      !state?.disabled ||
      existingIdentityScopes.has(key) ||
      collisionIdentityScopes.has(key) ||
      newUsers.some(
        item =>
          identityOrganizationKey(item.record.last, item.record.first, item.record.organization) ===
          key
      )
    )
      continue;
    const record: UserRecord = {
      id: uid(),
      systemId: sourceSystem.id,
      organization: selected.organization,
      affiliatedOrganizations: [],
      last: selected.identity.last,
      first: selected.identity.first,
      middle: '',
      email: '',
      disabled: true,
      roles: [selected.role],
      privilegedUsernames: [],
      privilegedTypes: normalizePrivilegedTypes(selected.privilegedTypes),
      artifacts: [{ kind: 'SAAR', filename: selected.filename, path: selected.evidence.path }],
      extractionProvenance: filenameExtractionProvenance(
        selected.filename,
        'Historical disabled account identity parsed from the canonical SAAR filename.',
        'Account type parsed from the canonical SAAR filename.'
      ),
      changes: [
        {
          timestamp: new Date().toISOString(),
          actor: currentActor(),
          action: 'Create disabled historical user from newest SAAR status',
          description: `The newest dated SAAR is marked DISABLED: ${selected.filename}`,
          rolesBefore: [],
          rolesAfter: [selected.role],
          files: [selected.filename]
        }
      ],
      exceptions: []
    };
    newUsers.push({
      id: record.id,
      record,
      source: `Disabled SAAR history: ${selected.filename}`,
      emailRequired: false
    });
  }
  const proposedNewUserScopes = new Set(
      newUsers.map(item =>
        identityOrganizationKey(item.record.last, item.record.first, item.record.organization)
      )
    ),
    supportingGroups = new Map<
      string,
      {
        identity: { last: string; first: string };
        organization: string;
        items: ScannedEvidence[];
      }[]
    >(),
    scanDate = new Date();
  for (const item of activeEvidence) {
    if (
      !sameYearSupportingEvidenceEligible(
        item.filename,
        scanDate,
        complianceTimeZoneFor(sourceSystem.id)
      )
    )
      continue;
    const identity = identityFromFilename(item.filename),
      kind = syncKinds.find(
        candidate => candidate !== 'SAAR' && filenameMatchesKind(item.filename, candidate, systemId)
      );
    if (!identity || !kind) continue;
    const organization = organizationFromFolderPath(item.path, h.name, identity),
      key = identityOrganizationKey(identity.last, identity.first, organization);
    if (
      existingIdentityScopes.has(key) ||
      proposedNewUserScopes.has(key) ||
      collisionIdentityScopes.has(key)
    )
      continue;
    const groups = supportingGroups.get(key) ?? [],
      matching = groups.find(
        group => group.organization.toUpperCase() === organization.toUpperCase()
      );
    if (matching) matching.items.push(item);
    else groups.push({ identity, organization, items: [item] });
    supportingGroups.set(key, groups);
  }
  for (const [key, groups] of supportingGroups) {
    const [group] = groups;
    if (groups.length !== 1 || !group) {
      identityConflicts.push({
        identity: key,
        detail:
          'Supporting evidence for this new user appears in more than one organization folder. No user record was proposed.',
        files: groups.flatMap(group => group.items.map(item => item.path))
      });
      continue;
    }
    const kinds = syncKinds.filter(
        kind =>
          kind !== 'SAAR' &&
          group.items.some(item => filenameMatchesKind(item.filename, kind, systemId))
      ),
      privileged =
        kinds.some(kind =>
          ['8140 Cert Memo', 'Privileged User Training Cert', 'DTA Training'].includes(kind)
        ) ||
        group.items.some(
          item => fileTokens(item.filename).has('PRIV') || fileTokens(item.filename).has('DTA')
        ),
      privilegedTypes = group.items.some(item => fileTokens(item.filename).has('DTA'))
        ? ['DTA']
        : [],
      record: UserRecord = {
        id: uid(),
        systemId: sourceSystem.id,
        organization: group.organization,
        affiliatedOrganizations: [],
        last: group.identity.last,
        first: group.identity.first,
        middle: '',
        email: '',
        disabled: false,
        roles: [privileged ? 'Privileged' : 'General'],
        privilegedUsernames: [],
        privilegedTypes,
        artifacts: [],
        extractionProvenance: filenameExtractionProvenance(group.items[0]?.filename ?? ''),
        changes: [],
        exceptions: []
      };
    record.artifacts = kinds.flatMap(kind => {
      const newest = newestMatch(group.items, kind, item => item.filename, new Date(), systemId);
      return newest ? [{ kind, filename: newest.filename, path: newest.path }] : [];
    });
    newUsers.push({
      id: record.id,
      record,
      source: `Supporting evidence: ${record.artifacts.map(artifact => artifact.filename).join('; ')}`,
      emailRequired: false
    });
  }
  for (const item of newUsers) {
    const possibleMatches = possibleExistingUserMatches(item.record, sourceUsers);
    if (possibleMatches.length) item.possibleMatches = possibleMatches;
  }
  const correctionFilenames = new Set(newUserCorrections.map(item => item.evidence.filename)),
    evidenceFiles = files.filter(filename => looksLikeEvidenceFilename(filename, systemId)),
    knownUsers = [...sourceUsers, ...newUsers.map(item => item.record)],
    unmatched = evidenceFiles.filter(
      filename =>
        !filenameMatchesKind(filename, 'SAAR') &&
        !correctionFilenames.has(filename) &&
        !formMatchedSources.has(filename) &&
        !knownUsers.some(u => filenameIdentityMatches(filename, u))
    ),
    duplicateCandidates = duplicateArchiveCandidates(
      sourceUsers.filter(
        user =>
          !conflictingIdentityScopes.has(
            identityOrganizationKey(user.last, user.first, user.organization)
          )
      ),
      activeEvidence,
      candidates,
      h.name
    ),
    incompleteActivePdfCorrections = scanResult.evidence
      .filter(
        item =>
          !insidePermanentSaarArchive(item.path) &&
          !insideOrganizationRework(item.path) &&
          !normalizationCollisionPaths.has(scanPathKey(item.path)) &&
          pdfFilenameNeedsRework(
            item.filename,
            organizationFromFolderPath(item.path, h.name, identityFromFilename(item.filename)),
            systemId
          )
      )
      .map(item => {
        const kind = allEvidenceKinds().find(candidate =>
          filenameMatchesKind(item.filename, candidate, systemId)
        );
        return {
          id: `rework:${item.id}`,
          filename: item.filename,
          path: item.path,
          reason: futureEvidenceDate(item.filename)
            ? `The filename's date (${futureEvidenceDate(item.filename)}) is in the future. Correct the date to the day the document was signed or completed.`
            : kind
              ? `Recognized as ${kind}, but the filename failed the strict canonical Last_First_(ORG)_Artifact_DDMMMYYYY storage gate.`
              : 'Unidentified PDF: no supported artifact type could be determined from the filename.',
          ref: item.ref
        };
      });
  const correctionSources: ReworkCandidate[] = [
      ...invalidZipCorrections,
      ...newUserCorrections
        .filter(item => !insideOrganizationRework(item.evidence.path))
        .map(item => ({
          id: `rework:${item.evidence.id}`,
          filename: item.evidence.filename,
          path: item.evidence.path,
          reason: item.reason,
          ref: item.evidence.ref
        })),
      ...incompleteActivePdfCorrections,
      ...scanResult.rejected
        .filter(
          item =>
            item.filename.toLowerCase().endsWith('.pdf') &&
            !!item.path &&
            !insideOrganizationRework(item.path) &&
            !!item.ref
        )
        .map(item => ({
          id: `rework:${item.path}`,
          filename: item.filename,
          path: item.path!,
          reason: item.reason,
          ref: item.ref!
        }))
    ],
    archiveCandidates = distinctByPath(duplicateCandidates).filter(
      candidate => !inUsePaths.has(scanPathKey(candidate.path))
    ),
    reworkCandidates = distinctByPath(correctionSources).filter(
      candidate => !inUsePaths.has(scanPathKey(candidate.path))
    ),
    excludedCleanupPaths = [
      ...scanResult.rejected.flatMap(item =>
        item.path && inUsePaths.has(scanPathKey(item.path)) ? [item.path] : []
      ),
      ...archiveCandidates.map(candidate => candidate.path),
      ...reworkCandidates.map(candidate => candidate.path),
      ...collisionCandidates.flatMap(candidate => [
        candidate.incoming.path,
        candidate.existing.path
      ])
    ];
  throwIfSyncCancelled(controller.signal);
  return {
    knownUsers,
    excludedCleanupPaths,
    archiveCandidates,
    reworkCandidates,
    newUsers,
    unmatched
  };
}
