import {
  type IdentityConflict,
  type ReactivationCandidate,
  type ScannedEvidence,
  type StorageRoot,
  type SyncCandidate
} from '../application/tracker-workflow-types.ts';
import { type UserRecord } from '../domain/tracker-models.ts';
import { saarAccountDate } from './evidence-storage.ts';
import { type SaarReadResult } from '../application/saar-reader.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import {
  canRecoverNewUserSaarFromForm,
  canonicalArtifactKind,
  disabledSaarFilename,
  filenameMatchesKind,
  identityFromFilename,
  validateNewUserSaarFilename
} from '../lib/filename-utils.ts';
import {
  reactivationSaarEligibility,
  saarAccountMetadata,
  saarAccountMetadataChanged
} from '../application/workflow-utils.ts';
import {
  derivedAffiliatedOrganizations,
  withSaarDesignationAffiliation
} from '../lib/affiliated-organization-utils.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import { saarExtractionProvenance } from '../application/extraction-provenance.ts';
import { matchingEvidenceForUser } from '../lib/evidence-match-utils.ts';
import {
  newestArtifactFor,
  newestMatch,
  daysUntilDueFor,
  requiredKinds,
  statusFor
} from '../application/user-status-utils.ts';
import { validEmail } from './page-helpers.ts';

import { type SyncSessionContext } from './sync-session.ts';
import { type SaarAccountFile, type UpdateProcessing } from './sync-phase-types.ts';
import { identityOrganizationKey } from './sync-identity.ts';

/** What the matching step reads from the Sync in progress. */
/** Days until a Current requirement falls due, when that is within the due-soon window. */
function dueSoonDays(user: UserRecord, kind: string) {
  const asOf = new Date();
  return statusFor(user, kind, asOf) === 'Current' ? daysUntilDueFor(user, kind, asOf) : undefined;
}

export type MatchSyncEvidenceInput = {
  activeEvidence: ScannedEvidence[];
  collisionIdentityScopes: Set<string>;
  conflictingIdentityScopes: Set<string>;
  controller: AbortController;
  evidenceByIdentity: Map<string, ScannedEvidence[]>;
  existingEmailGroups: Map<string, UserRecord[]>;
  existingIdentityGroups: Map<string, UserRecord[]>;
  h: StorageRoot;
  identityConflicts: IdentityConflict[];
  reactivationCandidates: ReactivationCandidate[];
  readSaarOnce: SyncSessionContext['readSaarOnce'];
  saarAccountSelections: Map<string, SaarAccountFile>;
  saarReads: Map<string, SaarReadResult>;
  sourceUsers: UserRecord[];
  systemId: string;
  updateProcessing: UpdateProcessing;
};

/**
 * The Sync's matching step: matches each existing user's evidence and SAARs in the scan to that user and
 * builds the update candidates, setting aside SAARs for new users. Moved unchanged out of syncMapped.
 */
export async function matchSyncEvidence(input: MatchSyncEvidenceInput) {
  const {
    activeEvidence,
    collisionIdentityScopes,
    conflictingIdentityScopes,
    controller,
    evidenceByIdentity,
    existingEmailGroups,
    existingIdentityGroups,
    h,
    identityConflicts,
    reactivationCandidates,
    readSaarOnce,
    saarAccountSelections,
    saarReads,
    sourceUsers,
    systemId,
    updateProcessing
  } = input;
  const candidates: SyncCandidate[] = [];
  updateProcessing('Matching Existing User Records', 0, sourceUsers.length, undefined, 'users');
  for (const [userIndex, u] of sourceUsers.entries()) {
    throwIfSyncCancelled(controller.signal);
    if (conflictingIdentityScopes.has(identityOrganizationKey(u.last, u.first, u.organization)))
      continue;
    const possible = matchingEvidenceForUser(evidenceByIdentity, u, (item, user) =>
      organizationFromFolderPath(item.path, h.name, { last: user.last, first: user.first })
    );
    for (const kind of requiredKinds(u)) {
      if (u.disabled && kind === 'SAAR') continue;
      const match = newestMatch(possible, kind, item => item.filename, new Date(), systemId),
        current = newestArtifactFor(u, kind)?.filename ?? '',
        organization = match
          ? organizationFromFolderPath(match.path, h.name, { last: u.last, first: u.first })
          : undefined;
      if (
        match &&
        (match.filename !== current ||
          (organization &&
            organization.trim().toUpperCase() !== u.organization.trim().toUpperCase()))
      ) {
        const preview = {
          ...u,
          organization: organization ?? u.organization,
          artifacts: [
            ...u.artifacts.filter(a => canonicalArtifactKind(a.kind) !== kind),
            { kind, filename: match.filename }
          ]
        };
        candidates.push({
          id: `${u.id}:${kind}`,
          userId: u.id,
          kind,
          filename: match.filename,
          path: match.path,
          status: statusFor(preview, kind),
          dueDays: dueSoonDays(preview, kind),
          organization
        });
      }
    }
    const processed = userIndex + 1;
    if (processed === sourceUsers.length || processed === 1 || processed % 25 === 0)
      updateProcessing(
        'Matching Existing User Records',
        processed,
        sourceUsers.length,
        `${candidates.length} potential artifact update${candidates.length === 1 ? '' : 's'} identified.`,
        'users'
      );
  }
  const existingByScope = new Map(
      Array.from(existingIdentityGroups.entries())
        .filter(([, group]) => group.length === 1)
        .map(([key, group]) => [key, group[0]])
    ),
    existingIdentityScopes = new Set(existingIdentityGroups.keys()),
    formMatchedSources = new Set<string>(),
    saarGroups = new Map<string, SaarAccountFile[]>(),
    newUserCorrections: { evidence: ScannedEvidence; reason: string }[] = [];
  for (const evidence of activeEvidence) {
    throwIfSyncCancelled(controller.signal);
    const filename = evidence.filename;
    if (!filenameMatchesKind(filename, 'SAAR')) continue;
    if (disabledSaarFilename(filename)) continue;
    const filenameIdentity = identityFromFilename(filename);
    const filenameFolderOrganization = organizationFromFolderPath(
      evidence.path,
      h.name,
      filenameIdentity
    );
    let validation = validateNewUserSaarFilename(filename, {
        organization: filenameFolderOrganization
      }),
      read = saarReads.get(evidence.id);
    if (
      !validation.valid &&
      canRecoverNewUserSaarFromForm(filename, { organization: filenameFolderOrganization })
    ) {
      read ??= await readSaarOnce(evidence, controller.signal, false);
      saarReads.set(evidence.id, read);
      validation = validateNewUserSaarFilename(filename, {
        identity: read.identity,
        organization: filenameFolderOrganization || read.organization,
        accountActionDate: saarAccountDate(read),
        allowDisabled: read.disabledBySigned === true
      });
    }
    if (!validation.valid) {
      newUserCorrections.push({ evidence, reason: read?.error ?? validation.reason });
      continue;
    }
    validation = {
      ...validation,
      organization:
        organizationFromFolderPath(evidence.path, h.name, validation.identity) ||
        validation.organization
    };
    if (saarReads.has(evidence.id)) formMatchedSources.add(filename);
    const key = identityOrganizationKey(
      validation.identity.last,
      validation.identity.first,
      validation.organization
    );
    if (conflictingIdentityScopes.has(key) || collisionIdentityScopes.has(key)) continue;
    const existing = existingByScope.get(key);
    if (existing) {
      read ??= await readSaarOnce(evidence, controller.signal, !existing.email.trim());
      saarReads.set(evidence.id, read);
      const current = newestArtifactFor(existing, 'SAAR')?.filename ?? '',
        organization = validation.organization,
        candidateId = `${existing.id}:SAAR`,
        detectedAccount = saarAccountMetadata(validation.role, validation.privilegedTypes),
        accountChanged = saarAccountMetadataChanged(
          existing,
          validation.role,
          validation.privilegedTypes
        );
      if (organization.toUpperCase() !== existing.organization.toUpperCase()) {
        identityConflicts.push({
          identity: key,
          detail: `The SAAR organization ${organization} conflicts with the User Directory organization ${existing.organization}. Automatic matching is blocked until an operator resolves the identity.`,
          files: [
            filename,
            `${existing.last}, ${existing.first} · ${existing.organization} · ${existing.email}`
          ]
        });
        continue;
      }
      if (existing.disabled && saarAccountSelections.get(key)?.filename !== filename) continue;
      const reactivation = existing.disabled
        ? reactivationSaarEligibility(existing, filename)
        : undefined;
      if (existing.disabled && !reactivation?.eligible) {
        identityConflicts.push({
          identity: key,
          detail: `An active SAAR matches a Disabled User Directory record, but reactivation was not proposed: ${reactivation?.reason ?? 'the account dates could not be compared'} The account remains Disabled.`,
          files: [
            filename,
            `${existing.last}, ${existing.first} · ${existing.organization} · ${existing.email} · Disabled`
          ]
        });
        continue;
      }
      let detectedEmail = '';
      if (!existing.email.trim()) {
        const proposedEmail = oneLine(read.email);
        if (validEmail(proposedEmail)) {
          const otherOwners = (existingEmailGroups.get(proposedEmail.toUpperCase()) ?? []).filter(
            user => user.id !== existing.id
          );
          if (otherOwners.length)
            identityConflicts.push({
              identity: proposedEmail,
              detail:
                'The SAAR Official Email belongs to another User Directory record. The SAAR can still be reviewed, but the email was not applied automatically.',
              files: [
                filename,
                ...otherOwners.map(
                  user =>
                    `${user.last}, ${user.first} · ${user.organization} · ${user.disabled ? 'Disabled' : 'Active'}`
                )
              ]
            });
          else detectedEmail = proposedEmail;
        }
      }
      const emailForTags = detectedEmail || existing.email,
        detectedAffiliations = read.designation
          ? withSaarDesignationAffiliation(existing.affiliatedOrganizations, read.designation)
          : derivedAffiliatedOrganizations({ ...existing, email: emailForTags }),
        affiliationsChanged =
          detectedAffiliations.join('\0') !== existing.affiliatedOrganizations.join('\0');
      if (filename !== current || detectedEmail || accountChanged || affiliationsChanged) {
        const preview = {
          ...existing,
          roles: detectedAccount.roles,
          privilegedTypes: detectedAccount.privilegedTypes,
          artifacts: [
            ...existing.artifacts.filter(a => canonicalArtifactKind(a.kind) !== 'SAAR'),
            { kind: 'SAAR', filename }
          ]
        };
        if (!candidates.some(candidate => candidate.id === candidateId))
          candidates.push({
            id: candidateId,
            userId: existing.id,
            kind: 'SAAR',
            filename,
            path: evidence.path,
            status: statusFor(preview, 'SAAR'),
            dueDays: dueSoonDays(preview, 'SAAR'),
            organization,
            roles: detectedAccount.roles,
            privilegedTypes: detectedAccount.privilegedTypes,
            affiliatedOrganizations: detectedAffiliations,
            extractionProvenance: saarExtractionProvenance(read, filename, organization),
            ...(detectedEmail ? { email: detectedEmail } : {})
          });
      }
      if (
        existing.disabled &&
        reactivation?.eligible &&
        reactivation.activeDate &&
        reactivation.disabledDate
      )
        reactivationCandidates.push({
          userId: existing.id,
          candidateId,
          filename,
          userLabel: `${existing.last}, ${existing.first}`,
          activeDate: reactivation.activeDate.toISOString().slice(0, 10),
          disabledDate: reactivation.disabledDate.toISOString().slice(0, 10)
        });
      continue;
    }
    const group = saarGroups.get(key),
      item = { evidence, filename, ...validation };
    if (group) group.push(item);
    else saarGroups.set(key, [item]);
  }
  return {
    candidates,
    existingIdentityScopes,
    formMatchedSources,
    newUserCorrections,
    saarGroups
  };
}
