import {
  allEvidenceKinds,
  filenameIdentityMatches,
  filenameMatchesKind,
  identityFromFilename,
  identityKey,
  identityOrganizationKey,
  looksLikeEvidenceFilename,
  pdfFilenameNeedsRework
} from '../lib/filename-utils.ts';
import {
  insideActiveOrganizationFolder,
  insideOrganizationRework,
  insidePermanentSaarArchive,
  type ReworkRetentionResult
} from './evidence-storage.ts';
import { commitSyncRuns, scanPathKey, warnAuditFailure } from './system-storage.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import type {
  ArchiveCandidate,
  CollisionCandidate,
  DisabledStatusUpdate,
  IdentityConflict,
  ReactivationCandidate,
  ReworkCandidate,
  ScannedEvidence,
  StorageRoot,
  SyncCandidate,
  SyncNewUser
} from '../application/tracker-workflow-types.ts';
import { distinctByPath, selectLoosePdfCleanupCandidates } from '../lib/cleanup-utils.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { requiredKinds } from '../application/user-status-utils.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { errorAuditAction, errorDetail } from '../lib/error-utils.ts';
import { duplicateContentGroups } from '../application/workflow-utils.ts';
import { completedSaarsInScan } from '../application/signed-saar-routing.ts';
import { recordsFingerprint } from '../application/last-results.ts';
import { sha256Hex } from '../application/backup-utils.ts';
import { appendAudit } from './storage-session.ts';
import type { SyncScanResult, SyncSessionContext } from './sync-session.ts';
import type { SyncMode } from '../lib/sync-mode-utils.ts';
import type { SystemRecord, UserRecord } from '../domain/tracker-models.ts';

/** What presentSyncReview uses from syncMapped. */
export type PresentSyncReviewInput = {
  activeEvidence: ScannedEvidence[];
  baseSystems: SystemRecord[];
  baseUsers: UserRecord[];
  candidates: SyncCandidate[];
  collisionCandidates: CollisionCandidate[];
  conflictingIdentityScopes: Set<string>;
  controller: AbortController;
  disabledStatusUpdates: DisabledStatusUpdate[];
  duplicateArchiveCandidates: (
    usersToCheck: UserRecord[],
    evidence: ScannedEvidence[],
    updates: SyncCandidate[],
    mappedFolderName?: string
  ) => ArchiveCandidate[];
  encryptedFilenameOverrideCount: number;
  files: string[];
  finishProcessing: SyncSessionContext['finishProcessing'];
  forceFull: boolean;
  formMatchedSources: Set<string>;
  h: StorageRoot;
  hashPdfOnce: SyncSessionContext['hashPdfOnce'];
  identityConflicts: IdentityConflict[];
  invalidZipCorrections: ReworkCandidate[];
  legacyImport: boolean;
  modeLabel: 'Legacy Import' | 'Daily Sync';
  newUserCorrections: { evidence: ScannedEvidence; reason: string }[];
  newUsers: SyncNewUser[];
  normalizationAudits: string[];
  normalizationCollisionPaths: Set<string>;
  organization: string | undefined;
  pendingSyncBySystem: SyncSessionContext['pendingSyncBySystem'];
  promotedRework: number;
  reactivationCandidates: ReactivationCandidate[];
  recognitionAliases: SyncSessionContext['recognitionAliases'];
  rememberSyncReview: SyncSessionContext['rememberSyncReview'];
  retention: ReworkRetentionResult;
  reworkValidatedPaths: Set<string>;
  saveGenerations: SyncSessionContext['saveGenerations'];
  scanDurationMs: number;
  scanResult: SyncScanResult;
  scopeLabel: string;
  setModal: SyncSessionContext['setModal'];
  setPendingSync: SyncSessionContext['setPendingSync'];
  setSelected: SyncSessionContext['setSelected'];
  setSyncText: SyncSessionContext['setSyncText'];
  setSystems: SyncSessionContext['setSystems'];
  setUsers: SyncSessionContext['setUsers'];
  sourceSystem: SystemRecord;
  sourceUsers: UserRecord[];
  sourceUsersById: Map<string, UserRecord>;
  syncDigests: SyncSessionContext['syncDigests'];
  syncMode: SyncMode;
  syncRunIds: string[];
  systemId: string;
  updateHealth: SyncSessionContext['updateHealth'];
  updateProcessing: SyncSessionContext['updateProcessing'];
  writeSystemManifest: SyncSessionContext['writeSystemManifest'];
};

/**
 * Sync's review stage: works out the user records that would change, the duplicates, archive, Rework and ZIP
 * candidates and the new systems and users, then either opens Sync Review with them or, when there is nothing to
 * review, saves the result and reports the Sync complete. Moved unchanged from syncMapped.
 */
export async function presentSyncReview(input: PresentSyncReviewInput) {
  const {
    activeEvidence,
    baseSystems,
    baseUsers,
    candidates,
    collisionCandidates,
    conflictingIdentityScopes,
    controller,
    disabledStatusUpdates,
    duplicateArchiveCandidates,
    encryptedFilenameOverrideCount,
    files,
    finishProcessing,
    forceFull,
    formMatchedSources,
    h,
    hashPdfOnce,
    identityConflicts,
    invalidZipCorrections,
    legacyImport,
    modeLabel,
    newUserCorrections,
    newUsers,
    normalizationAudits,
    normalizationCollisionPaths,
    organization,
    pendingSyncBySystem,
    promotedRework,
    reactivationCandidates,
    recognitionAliases,
    rememberSyncReview,
    retention,
    reworkValidatedPaths,
    saveGenerations,
    scanDurationMs,
    scanResult,
    scopeLabel,
    setModal,
    setPendingSync,
    setSelected,
    setSyncText,
    setSystems,
    setUsers,
    sourceSystem,
    sourceUsers,
    sourceUsersById,
    syncDigests,
    syncMode,
    syncRunIds,
    systemId,
    updateHealth,
    updateProcessing,
    writeSystemManifest
  } = input;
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
          reason: kind
            ? `Recognized as ${kind}, but the filename failed the strict canonical Last_First_(ORG)_Artifact_DDMMMYYYY storage gate.`
            : 'Unidentified PDF: no supported artifact type could be determined from the filename.',
          ref: item.ref
        } as ReworkCandidate;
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
            !insideOrganizationRework(item.path!) &&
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
    archiveCandidates = distinctByPath(duplicateCandidates),
    reworkCandidates = distinctByPath(correctionSources),
    excludedCleanupPaths = [
      ...archiveCandidates.map(candidate => candidate.path),
      ...reworkCandidates.map(candidate => candidate.path),
      ...collisionCandidates.flatMap(candidate => [
        candidate.incoming.path,
        candidate.existing.path
      ])
    ];
  throwIfSyncCancelled(controller.signal);
  const zipCandidates =
    forceFull || legacyImport
      ? []
      : selectLoosePdfCleanupCandidates(
          activeEvidence,
          knownUsers.filter(
            user =>
              !conflictingIdentityScopes.has(
                identityOrganizationKey(user.last, user.first, user.organization)
              )
          ),
          (item, user) =>
            filenameIdentityMatches(item.filename, user) &&
            requiredKinds(user).some(kind => filenameMatchesKind(item.filename, kind, systemId)),
          excludedCleanupPaths,
          item => insideActiveOrganizationFolder(item.path, h.name)
        ).map(item => ({
          id: `zip:${item.id}`,
          filename: item.filename,
          path: item.path,
          ref: item.ref
        }));
  const duplicateReviewKeys = new Set<string>();
  for (const candidate of archiveCandidates) {
    const user = sourceUsersById.get(candidate.userId);
    if (user) duplicateReviewKeys.add(identityKey(user.last, user.first));
  }
  const duplicateHashTargets = activeEvidence.filter(item => {
    const identity = identityFromFilename(item.filename);
    return identity && duplicateReviewKeys.has(identityKey(identity.last, identity.first));
  });
  const hashedEvidence: { filename: string; path: string; sha256: string }[] = [];
  if (duplicateHashTargets.length) {
    const hashResults = await mapWithConcurrency(
      duplicateHashTargets,
      4,
      async item => {
        try {
          return { item, sha256: await hashPdfOnce(item, controller.signal) };
        } catch (error) {
          throwIfSyncCancelled(controller.signal);
          return {
            item,
            error: errorDetail(error, 'Duplicate-content hashing could not read this file.')
          };
        }
      },
      {
        signal: controller.signal,
        onCompleted: (completed, total, index) =>
          updateProcessing(
            'Checking Duplicate PDF Content',
            completed,
            total,
            `Completed ${completed} of ${total}: ${duplicateHashTargets[index].filename}`,
            'files'
          )
      }
    );
    for (const result of hashResults)
      if ('sha256' in result)
        hashedEvidence.push({
          filename: result.item.filename,
          path: result.item.path,
          sha256: result.sha256!
        });
      else
        normalizationAudits.push(
          errorAuditAction(
            `Duplicate-content hashing skipped ${result.item.path}.`,
            result.error ?? 'The file could not be hashed.'
          )
        );
  }
  const contentDuplicates = duplicateContentGroups(hashedEvidence),
    externalSharedAdditions = activeEvidence.filter(item => item.externalSharedAddition),
    nextSystems = [...baseSystems.filter(s => s.id !== sourceSystem.id), sourceSystem],
    nextUsers = [...baseUsers.filter(u => u.systemId !== sourceSystem.id), ...sourceUsers],
    review = {
      baseSaveGeneration: saveGenerations.current(sourceSystem.id),
      systemId: sourceSystem.id,
      handle: h,
      mode: syncMode,
      fullRescan: forceFull,
      organization,
      syncRunIds: Array.from(new Set(syncRunIds)),
      scanned: scanResult.scanned,
      unchanged: scanResult.unchanged,
      validated: scanResult.validated,
      ignored: scanResult.ignored,
      scanDurationMs,
      systems: nextSystems,
      users: nextUsers,
      evidence: activeEvidence,
      externalSharedAdditions,
      candidates,
      archiveCandidates,
      zipCandidates,
      reworkCandidates,
      collisionCandidates,
      newUsers,
      disabledStatusUpdates,
      reactivationCandidates,
      unmatched,
      rejected: scanResult.rejected,
      contentDuplicates,
      identityConflicts,
      completedSaars: completedSaarsInScan(
        activeEvidence,
        item => syncDigests.current.find(item),
        item => organizationFromFolderPath(item.path, h.name, identityFromFilename(item.filename))
      )
    },
    retentionSummary = retention.moved.length
      ? ` Archive preflight moved ${retention.moved.length} administrative or misplaced file${retention.moved.length === 1 ? '' : 's'} without using age as a compliance-removal gate.`
      : '',
    retentionModeSummary =
      retention.dailyFullSweep === false
        ? ` Daily Archive preflight already completed; ${retention.unchangedSkipped ?? 0} unchanged preflight file${retention.unchangedSkipped === 1 ? ' was' : 's were'} skipped.`
        : ' Daily Archive preflight completed.',
    preservedCount = retention.preserved?.length ?? 0,
    preservationSummary = preservedCount
      ? ` Preserved ${preservedCount} operator-marked Incomplete file${preservedCount === 1 ? '' : 's'} for manual review; no file was automatically deleted.`
      : '',
    reworkSummary = legacyImport
      ? ` ${reworkValidatedPaths.size} REWORK file${reworkValidatedPaths.size === 1 ? ' was' : 's were'} fully revalidated.`
      : ' Unchanged REWORK files used the validated Sync index.',
    promotionSummary = promotedRework
      ? ` ${promotedRework} corrected Rework file${promotedRework === 1 ? ' was' : 's were'} normalized when needed, promoted, rediscovered, and included in database matching.`
      : '',
    encryptedSummary = encryptedFilenameOverrideCount
      ? ` ${encryptedFilenameOverrideCount} encrypted PDF${encryptedFilenameOverrideCount === 1 ? ' was' : 's were'} accepted by the complete filename gate; contents were not verified.`
      : '',
    externalSummary = externalSharedAdditions.length
      ? ` Warning: ${externalSharedAdditions.length} file${externalSharedAdditions.length === 1 ? ' was' : 's were'} found on the shared drive without a matching A.U.D.I.T. publication receipt.`
      : '',
    scanSummary = `${modeLabel}: ${scanResult.scanned} discovered in ${scopeLabel} in ${(scanDurationMs / 1000).toFixed(1)} seconds; ${scanResult.unchanged} unchanged evidence file${scanResult.unchanged === 1 ? '' : 's'} skipped; ${scanResult.validated} new or changed evidence file${scanResult.validated === 1 ? '' : 's'} fully validated; ${scanResult.ignored} non-evidence file${scanResult.ignored === 1 ? '' : 's'} ignored.${retentionModeSummary}${reworkSummary}${retentionSummary}${preservationSummary}${promotionSummary}${encryptedSummary} ${externalSummary}`;
  const hasReviewItems = !!(
    candidates.length ||
    archiveCandidates.length ||
    zipCandidates.length ||
    reworkCandidates.length ||
    collisionCandidates.length ||
    newUsers.length ||
    disabledStatusUpdates.length ||
    reactivationCandidates.length ||
    unmatched.length ||
    scanResult.rejected.length ||
    contentDuplicates.length ||
    identityConflicts.length ||
    externalSharedAdditions.length
  );
  updateHealth(sourceSystem.id, { lastSync: new Date().toISOString() });
  if (hasReviewItems) {
    pendingSyncBySystem.current.set(sourceSystem.id, review);
    setPendingSync(review);
    rememberSyncReview(sourceSystem.id, review, baseSystems, baseUsers);
    setSyncText('Sync');
    setModal('sync-review');
    const cleanUpCount =
      archiveCandidates.length +
      zipCandidates.length +
      reworkCandidates.length +
      collisionCandidates.length;
    finishProcessing(
      collisionCandidates.length ? 'Scan Complete With Review Items' : 'Scan Complete',
      scanResult.scanned,
      scanResult.scanned,
      `${scanSummary} ${candidates.length} update${candidates.length === 1 ? '' : 's'}, ${newUsers.length} new user${newUsers.length === 1 ? '' : 's'}, and ${cleanUpCount} clean-up action${cleanUpCount === 1 ? '' : 's'} are ready for review${collisionCandidates.length ? `; ${collisionCandidates.length} safe filename collision${collisionCandidates.length === 1 ? ' requires' : 's require'} an operator decision` : ''}.`,
      'files'
    );
  } else {
    pendingSyncBySystem.current.delete(sourceSystem.id);
    setPendingSync(null);
    setSelected(sourceSystem.id);
    // No changes: leave the database, its checksum, and its backups untouched (field order alone is not a change).
    const recordsChanged =
      (await recordsFingerprint(
        nextSystems,
        nextUsers,
        recognitionAliases,
        sourceSystem.id,
        sha256Hex
      )) !==
      (await recordsFingerprint(
        baseSystems,
        baseUsers,
        recognitionAliases,
        sourceSystem.id,
        sha256Hex
      ));
    if (recordsChanged) {
      setSystems(nextSystems);
      setUsers(nextUsers);
      await writeSystemManifest(h, sourceSystem.id, nextSystems, nextUsers);
    }
    await commitSyncRuns(h, Array.from(new Set(syncRunIds)));
    warnAuditFailure(
      await appendAudit(
        `${modeLabel.toUpperCase()}${forceFull ? ' FULL RESCAN' : ''}: scope ${scopeLabel}; no new evidence matches; ${recordsChanged ? 'database saved with refreshed evidence details' : 'no record changes, database and backups not rewritten'}; scanned ${scanResult.scanned} files in ${scanDurationMs} milliseconds; skipped ${scanResult.unchanged} unchanged; validated ${scanResult.validated} new or changed`,
        sourceSystem.id
      )
    );
    setSyncText('No Updates');
    setTimeout(() => setSyncText('Sync'), 2200);
    finishProcessing(
      'Scan Complete',
      scanResult.scanned,
      scanResult.scanned,
      `${scanSummary} No new users, evidence updates, or clean-up actions were found.`,
      'files'
    );
  }
}
