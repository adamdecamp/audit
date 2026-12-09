import type { Dispatch, SetStateAction, RefObject } from 'react';
import {
  type CollisionResolution,
  type EvidenceHandle,
  type PendingSync,
  type StorageRoot,
  type SyncCandidate,
  type SyncNewUser
} from '../application/tracker-workflow-types.ts';
import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import {
  type ReworkRetentionResult,
  archiveEvidenceBatch,
  browserOrganizationScope,
  compressEvidenceBatch,
  insideActiveOrganizationFolder,
  insideOrganizationRework,
  insidePermanentSaarArchive,
  processReworkRetention,
  relabelUserArtifacts,
  resolveEvidenceCollision,
  restoreActiveArchivedEvidence,
  reworkEvidenceBatch,
  withStorageBatchTimeout
} from './evidence-storage.ts';
import { type SaarReadResult } from '../application/saar-reader.ts';
import {
  staleSyncReviewMessage,
  staleSyncReviewTitle,
  syncReviewIsCurrent
} from '../application/sync-review-guard.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import { isSyncCancellation, throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { type SyncMode, isLegacyImport, syncModeLabel } from '../lib/sync-mode-utils.ts';
import {
  evidenceFilenamePassesStorageGate,
  filenameIdentityMatches,
  filenameMatchesKind,
  identityFromFilename
} from '../lib/filename-utils.ts';
import {
  appendAudit,
  appendAudits,
  currentActor,
  isPortableRoot,
  portableRequest,
  reportOperationalError,
  requireActiveLease
} from './storage-session.ts';
import { applyConfirmedUserMatches } from '../application/sync-user-match-application.ts';
import {
  automaticDatabaseCompressionCandidateIds,
  duplicateContentGroups,
  removePreflightArchivedArtifacts
} from '../application/workflow-utils.ts';
import { approvedNewUserRecord } from '../application/sync-review-utils.ts';
import {
  distinctByPath,
  retainUnfinishedCleanup,
  selectLoosePdfCleanupCandidates,
  shouldReopenCleanupReview
} from '../lib/cleanup-utils.ts';
import {
  commitSyncRuns,
  persistSyncJob,
  readManifest,
  scanPathKey,
  warnAuditFailure,
  withStorageMutationTimeout
} from './system-storage.ts';
import { completedSaarsInScan } from '../application/signed-saar-routing.ts';
import { createSyncJob, type SyncJobCheckpoint } from '../application/sync-job-state.ts';
import type { createSyncDigests } from '../application/sync-file-digests.ts';
import type { ProcessingStatus } from '../components/ProcessingPanel.tsx';
import { defaultRequirementPolicy, evidenceKindsUnder } from '../domain/requirement-policy.ts';
import {
  insideArchiveTree,
  organizationFromFolderPath
} from '../application/document-renamer-utils.ts';
import { errorAuditAction, oneLineText as oneLine } from '../lib/error-utils.ts';
import { evidenceValidationCacheVersion } from '../lib/version.ts';
import { requiredKinds } from '../application/user-status-utils.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { recordsFingerprint } from '../application/last-results.ts';
import { runEvidenceMoveBatches } from '../application/evidence-move-batch.ts';
import { sha256Hex } from '../application/backup-utils.ts';
import { showOperationalError, validEmail } from './page-helpers.ts';
import { startLauncherProtectedOperation } from '../infrastructure/launcher-session-client.ts';
import { type PageContext } from './page-context.ts';
import { duplicateArchiveCandidates } from './sync-archive-candidates.ts';
import { createSyncScan } from './sync-scan.ts';
import { matchSyncEvidence } from './sync-evidence-matching.ts';
import { proposeSyncNewUsers } from './sync-new-users.ts';
import { findSyncDuplicateCandidates } from './sync-duplicate-candidates.ts';
import { applySyncReviewToUsers } from './sync-apply-records.ts';
import { verifyAppliedSyncEvidence } from './sync-apply-verification.ts';
import { normalizeSyncFilenames } from './sync-filename-normalization.ts';
import { renameSyncEvidenceFromContent } from './sync-content-renames.ts';
import { prepareSyncSaars } from './sync-saar-preparation.ts';
import { classifyFlattenedSaars } from './sync-saar-classification.ts';
import { promoteCorrectedRework } from './sync-rework-promotion.ts';
import { groupSyncIdentities } from './sync-identity-groups.ts';
import { reviewSyncCollisions } from './sync-collision-review.ts';

/** Sync checkpoints by system, kept across renders so an interrupted Sync can resume. */
export const activeSyncJobs = new Map<string, SyncJobCheckpoint>();

/** What the Sync workflow uses from the page: its current state, setters, refs, and page operations. */
export type SyncSessionContext = Pick<
  PageContext,
  | 'effectiveSelected'
  | 'failProcessing'
  | 'finishProcessing'
  | 'lastActivity'
  | 'pendingSync'
  | 'pendingSyncBySystem'
  | 'recognitionAliases'
  | 'saveGenerations'
  | 'setPendingSync'
  | 'setSelected'
  | 'setSessionMessage'
  | 'setSystems'
  | 'setUsers'
  | 'startProcessing'
  | 'syncAbort'
  | 'syncInProgress'
  | 'systems'
  | 'updateHealth'
  | 'updateProcessing'
  | 'users'
  | 'writeSystemManifest'
> & {
  hashPdfOnce: (
    item: {
      ref: EvidenceHandle;
      path: string;
      filename: string;
      size?: number;
      lastModifiedUnixMs?: number;
    },
    signal: AbortSignal
  ) => Promise<string>;
  readSaarOnce: (
    evidence: { ref: EvidenceHandle; path: string; size?: number; lastModifiedUnixMs?: number },
    signal: AbortSignal,
    recover: boolean
  ) => Promise<SaarReadResult>;
  rememberSyncReview: (
    systemId: string,
    review: PendingSync | null,
    baseSystems?: SystemRecord[],
    baseUsers?: UserRecord[]
  ) => void;
  setModal: (modal: 'sync-review' | null) => void;
  setProcessing: (action: SetStateAction<ProcessingStatus | null>) => void;
  setSessionState: (state: 'blocked') => void;
  setSyncRunning: Dispatch<SetStateAction<boolean>>;
  setSyncText: Dispatch<SetStateAction<string>>;
  syncDigests: RefObject<ReturnType<typeof createSyncDigests>>;
  syncSignatureRequirement: (
    systemId: string,
    filename: string,
    path: string
  ) => string | undefined;
};

/**
 * The Sync workflow: scan the mapped folder, review, and apply. The page calls this on every render, so each
 * function sees that render's state, as it did when these were declared inside the page component.
 */
export function createSyncSession(context: SyncSessionContext) {
  const {
    effectiveSelected,
    failProcessing,
    finishProcessing,
    hashPdfOnce,
    lastActivity,
    pendingSync,
    pendingSyncBySystem,
    readSaarOnce,
    recognitionAliases,
    rememberSyncReview,
    saveGenerations,
    setModal,
    setPendingSync,
    setProcessing,
    setSelected,
    setSessionMessage,
    setSessionState,
    setSyncRunning,
    setSyncText,
    setSystems,
    setUsers,
    startProcessing,
    syncAbort,
    syncDigests,
    syncInProgress,
    syncSignatureRequirement,
    systems,
    updateHealth,
    updateProcessing,
    users,
    writeSystemManifest
  } = context;
  const scan = createSyncScan({ effectiveSelected, syncDigests, syncSignatureRequirement });

  async function syncMapped(
    systemId: string,
    h: StorageRoot,
    baseSystems = systems,
    baseUsers = users,
    forceFull = false,
    organization?: string,
    syncMode: SyncMode = 'daily'
  ) {
    if (syncAbort.current) return;
    const controller = new AbortController();
    syncAbort.current = controller;
    syncInProgress.current = true;
    lastActivity.current = Date.now();
    setSyncRunning(true);
    let finishLauncherOperation: (() => void) | undefined;
    setSyncText('Scanning…');
    const scopeLabel = organization ? `${organization} Organization` : 'Entire System',
      legacyImport = isLegacyImport(syncMode),
      modeLabel = syncModeLabel(syncMode);
    const syncJob = createSyncJob(isPortableRoot(h) ? h.systemId : systemId, modeLabel, scopeLabel);
    activeSyncJobs.set(systemId, syncJob);
    startProcessing(
      forceFull ? `${scopeLabel} ${modeLabel} Full Rescan` : `${scopeLabel} ${modeLabel}`,
      'Loading the Local JSON Database',
      undefined,
      'files'
    );
    try {
      finishLauncherOperation = await startLauncherProtectedOperation();
      const prior = pendingSyncBySystem.current.get(systemId);
      if (prior) await commitSyncRuns(h, prior.syncRunIds);
      pendingSyncBySystem.current.delete(systemId);
      setPendingSync(null);
      rememberSyncReview(systemId, null);
      await persistSyncJob(h, syncJob);
      const shared = await readManifest(h, controller.signal, true);
      throwIfSyncCancelled(controller.signal);
      const currentSystem = baseSystems.find(s => s.id === systemId),
        sourceSystem = shared?.systems[0] ?? currentSystem;
      // Sync files and proposes users only for the types this system knows; another system's custom type stays unmatched.
      const syncKinds = evidenceKindsUnder(
        sourceSystem?.requirementPolicy ?? defaultRequirementPolicy
      );
      if (!sourceSystem) throw new Error('The selected information system could not be loaded.');
      let sourceUsers = (
        shared?.users.filter(u => u.systemId === sourceSystem.id) ??
        baseUsers.filter(u => u.systemId === sourceSystem.id)
      ).map(user => ({ ...user, artifacts: [...user.artifacts] }));
      if (forceFull) {
        updateProcessing(
          'Recovering Active Associated Evidence',
          0,
          sourceUsers.length,
          organization
            ? `Checking ${organization} Archive folders for evidence still associated with active users.`
            : 'Checking organization Archive folders for evidence still associated with active users.',
          'users'
        );
        const recovery = await restoreActiveArchivedEvidence(
          h,
          sourceUsers,
          controller.signal,
          organization
        );
        sourceUsers = recovery.users;
        throwIfSyncCancelled(controller.signal);
        const recoveredMoves = recovery.result.restored.filter(item => !item.alreadyActive);
        if (recoveredMoves.length || recovery.result.errors.length) {
          const actions = [
            ...recoveredMoves.map(
              item =>
                `RESTORE ACTIVE ASSOCIATED EVIDENCE: ${item.source} moved to ${item.path}; user ${item.userId}; artifact ${item.kind}; recorded association retained`
            ),
            ...recovery.result.errors.map(item =>
              errorAuditAction(
                `Active associated evidence recovery failed for ${item.filename}.`,
                item.message
              )
            )
          ];
          warnAuditFailure(await appendAudits(actions, sourceSystem.id));
        }
      }
      updateProcessing(
        'Applying Archive Preflight',
        0,
        undefined,
        organization
          ? `Checking only Organizations/${organization} within the selected Sync coverage.`
          : legacyImport || forceFull
            ? 'Checking the selected scope for retention and storage repair.'
            : 'Checking organization-root intake files, including REWORK files, without walking active evidence folders.',
        'files'
      );
      let retention: ReworkRetentionResult,
        portablePipelineScan: unknown,
        portablePipelineDiagnostics: Record<string, unknown> | undefined;
      if (isPortableRoot(h)) {
        await requireActiveLease(h);
        const query = `sync-pipeline?rules=${encodeURIComponent(evidenceValidationCacheVersion)}&full=${forceFull ? '1' : '0'}&legacy=${legacyImport ? '1' : '0'}${organization ? `&organization=${encodeURIComponent(organization)}` : ''}`,
          response = await portableRequest(h, query, { method: 'POST', signal: controller.signal }),
          pipeline = (await response.json()) as {
            retention: ReworkRetentionResult;
            scan: unknown;
            diagnostics?: Record<string, unknown>;
          };
        retention = pipeline.retention;
        portablePipelineScan = pipeline.scan;
        portablePipelineDiagnostics = pipeline.diagnostics;
      } else {
        if (!forceFull)
          throw new Error(
            'Routine Sync requires the portable app local workspace. Select Full Rescan to scan a mapped folder.'
          );
        retention = await processReworkRetention(
          h,
          controller.signal,
          forceFull,
          organization,
          legacyImport
        );
      }
      throwIfSyncCancelled(controller.signal);
      const retentionAudits = [
        ...retention.moved.map(
          item =>
            `${item.bucket === 'Unaccepted File Format' ? 'UNACCEPTED FILE FORMAT' : 'ARCHIVE PREFLIGHT'}: ${item.source} moved to ${item.archived}; evidence date ${item.evidenceDate}; destination ${item.bucket}; filename preserved`
        ),
        ...(retention.compressed ?? []).map(
          item =>
            `ARCHIVE COMPRESSION: ${item.source} converted to verified one-PDF ZIP ${item.compressed}; source PDF removed after ZIP verification`
        ),
        ...(retention.preserved ?? [])
          .filter(item => !item.auditRecorded)
          .map(
            item =>
              `PRESERVE OPERATOR-MARKED INCOMPLETE EVIDENCE: ${item.source}; SHA-256 ${item.sha256}; reason ${item.reason}`
          ),
        ...retention.errors.map(item =>
          errorAuditAction(`Archive preflight failed for ${item.path}.`, item.message)
        )
      ];
      if (retentionAudits.length)
        warnAuditFailure(await appendAudits(retentionAudits, sourceSystem.id));
      updateProcessing(
        'Discovering and Validating Files',
        0,
        undefined,
        'The file total will appear after folder discovery.',
        'files'
      );
      // The last file count reported by the scan; each rescan starts it again from 0.
      const scanReport = { lastReported: 0 };
      const scanProgress = (processed: number, total?: number, filename?: string) => {
        if (
          processed === 0 ||
          processed === 1 ||
          processed === total ||
          processed - scanReport.lastReported >= 5
        ) {
          scanReport.lastReported = processed;
          updateProcessing(
            'Discovering and Validating Files',
            processed,
            total,
            filename ? `Processing: ${oneLine(filename).slice(0, 120)}` : undefined,
            'files'
          );
        }
      };
      sourceUsers = removePreflightArchivedArtifacts(
        sourceUsers,
        retention.moved,
        new Date().toISOString(),
        currentActor()
      );
      const browserScope =
          organization && !isPortableRoot(h)
            ? await browserOrganizationScope(h, organization)
            : undefined,
        scanRoot: StorageRoot = browserScope?.directory ?? h,
        scanRelative = browserScope?.path ?? '',
        scanStarted = performance.now();
      let scanResult = await scan(
        scanRoot,
        scanProgress,
        controller.signal,
        [],
        0,
        new Map<string, EvidenceHandle>(),
        [],
        { value: 0 },
        [],
        scanRelative,
        forceFull,
        undefined,
        false,
        organization,
        legacyImport,
        portablePipelineScan
      );
      const scanDurationMs = Math.max(0, Math.round(performance.now() - scanStarted)),
        syncRunIds: string[] = [];
      if (scanResult.runId) syncRunIds.push(scanResult.runId);
      if (portablePipelineDiagnostics)
        console.info('A.U.D.I.T. Sync performance', portablePipelineDiagnostics);
      for (const moved of retention.moved)
        if (moved.bucket === 'Unaccepted File Format')
          scanResult.rejected.push({
            filename: moved.source.split('/').pop() ?? moved.source,
            path: moved.archived,
            reason:
              'Unaccepted File Format: only PDF evidence or a ZIP containing exactly one PDF is accepted. The file was renamed with REWORK_ in its organization folder.'
          });
      for (const error of retention.errors)
        scanResult.rejected.push({
          filename: error.path.split('/').pop() ?? error.path,
          path: error.path,
          reason: `Archive preflight failed: ${error.message}`
        });
      const normalizeSyncFilenamesResult = await normalizeSyncFilenames({
        controller,
        h,
        legacyImport,
        scanResult,
        systemId,
        updateProcessing
      });
      const {
        normalizationAudits,
        normalizationCollisionPaths,
        normalizationFailures,
        normalizedSourcePaths,
        queueCollision,
        renamedForVerification,
        trackReworkValidation,
        collisionDrafts,
        invalidZipPaths,
        invalidZipCorrections,
        reworkValidatedPaths
      } = normalizeSyncFilenamesResult;
      let { renamedDuringSync } = normalizeSyncFilenamesResult;
      const renameSyncEvidenceFromContentResult = await renameSyncEvidenceFromContent({
        controller,
        h,
        normalizationAudits,
        normalizationCollisionPaths,
        normalizationFailures,
        normalizedSourcePaths,
        queueCollision,
        recognitionAliases,
        renamedDuringSync,
        renamedForVerification,
        scanResult,
        sourceUsers,
        syncDigests,
        syncMode,
        systemId,
        updateProcessing
      });
      ({ renamedDuringSync } = renameSyncEvidenceFromContentResult);
      const prepareSyncSaarsResult = await prepareSyncSaars({
        controller,
        forceFull,
        h,
        legacyImport,
        normalizationAudits,
        normalizationCollisionPaths,
        normalizationFailures,
        normalizedSourcePaths,
        organization,
        queueCollision,
        readSaarOnce,
        renamedDuringSync,
        renamedForVerification,
        scan,
        scanProgress,
        scanRelative,
        scanReport,
        scanResult,
        scanRoot,
        sourceSystem,
        syncRunIds,
        trackReworkValidation,
        updateProcessing
      });
      ({ renamedDuringSync, scanResult } = prepareSyncSaarsResult);
      const { saarReads } = prepareSyncSaarsResult;
      await classifyFlattenedSaars({
        controller,
        h,
        legacyImport,
        scanResult,
        sourceSystem,
        systemId,
        updateProcessing
      });
      const promoteCorrectedReworkResult = await promoteCorrectedRework({
        controller,
        forceFull,
        h,
        legacyImport,
        normalizationCollisionPaths,
        organization,
        queueCollision,
        scan,
        scanProgress,
        scanRelative,
        scanReport,
        scanResult,
        scanRoot,
        sourceSystem,
        syncKinds,
        syncRunIds,
        systemId,
        trackReworkValidation,
        updateProcessing
      });
      ({ scanResult } = promoteCorrectedReworkResult);
      const { organizationFailurePaths, promotedRework } = promoteCorrectedReworkResult;
      const { collisionReviewPaths, collisionIdentityScopes, collisionCandidates } =
        await reviewSyncCollisions({
          collisionDrafts,
          controller,
          h,
          hashPdfOnce,
          queueCollision,
          scanResult,
          sourceUsers,
          systemId,
          updateProcessing
        });
      const groupSyncIdentitiesResult = groupSyncIdentities({
        collisionReviewPaths,
        h,
        invalidZipPaths,
        normalizationCollisionPaths,
        organizationFailurePaths,
        scanResult,
        sourceUsers,
        systemId
      });
      ({ sourceUsers } = groupSyncIdentitiesResult);
      const {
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
      } = groupSyncIdentitiesResult;
      const {
        candidates,
        existingIdentityScopes,
        formMatchedSources,
        newUserCorrections,
        saarGroups
      } = await matchSyncEvidence({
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
      });
      const {
        knownUsers,
        excludedCleanupPaths,
        archiveCandidates,
        reworkCandidates,
        newUsers,
        unmatched
      } = await proposeSyncNewUsers({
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
      });
      const { hashedEvidence, zipCandidates } = await findSyncDuplicateCandidates({
        activeEvidence,
        archiveCandidates,
        conflictingIdentityScopes,
        controller,
        excludedCleanupPaths,
        forceFull,
        h,
        hashPdfOnce,
        knownUsers,
        legacyImport,
        normalizationAudits,
        sourceUsersById,
        systemId,
        updateProcessing
      });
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
            item =>
              organizationFromFolderPath(item.path, h.name, identityFromFilename(item.filename))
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
    } catch (error) {
      if (isSyncCancellation(error)) {
        setSyncText('Sync Stopped');
        setProcessing(current =>
          current
            ? {
                ...current,
                phase: 'Sync Stopped by Operator',
                state: 'complete',
                detail: 'No scan results or database updates were applied after cancellation.'
              }
            : {
                title: 'System Sync',
                phase: 'Sync Stopped by Operator',
                processed: 0,
                unit: 'files',
                state: 'complete'
              }
        );
        setTimeout(() => setSyncText('Sync'), 2200);
      } else if (error instanceof SessionLeaseLostError) {
        setSessionState('blocked');
        setSessionMessage(`${error.message} Reconnect, then restart Sync.`);
        const reported = await showOperationalError(
          'Sync paused after the editor session changed; the database was not replaced.',
          error,
          systemId,
          { audit: false, fallback: 'The editor session changed during Sync.' }
        );
        updateHealth(systemId, { status: 'error', message: reported.detail });
        setSyncText('Sync Paused');
        failProcessing('Sync Paused — Reconnect Required', reported.message);
      } else {
        const reported = await showOperationalError(
          'Sync failed; the existing system database was not replaced.',
          error,
          systemId
        );
        updateHealth(systemId, { status: 'error', message: reported.detail });
        setSyncText('Sync Failed');
        failProcessing('Sync Failed', reported.message);
      }
    } finally {
      if (isPortableRoot(h))
        await portableRequest(h, 'sync-cache-clear', { method: 'POST' }).catch(() => undefined);
      finishLauncherOperation?.();
      syncInProgress.current = false;
      lastActivity.current = Date.now();
      if (syncAbort.current === controller) syncAbort.current = null;
      setSyncRunning(false);
    }
  }

  async function applyVerifiedSync(
    candidateIds: string[],
    reactivationUserIds: string[],
    discoveredUsers: SyncNewUser[],
    archiveIds: string[],
    zipIds: string[],
    reworkIds: string[],
    collisionResolutions: CollisionResolution[]
  ) {
    if (!pendingSync) return;
    if (!syncReviewIsCurrent(pendingSync, saveGenerations.current(pendingSync.systemId))) {
      pendingSyncBySystem.current.delete(pendingSync.systemId);
      setPendingSync(null);
      rememberSyncReview(pendingSync.systemId, null);
      setModal(null);
      notify(staleSyncReviewMessage, 'warning', staleSyncReviewTitle);
      return;
    }
    const matchedDiscoveries = discoveredUsers.filter(item => !!item.matchToUserId),
      newDiscoveries = discoveredUsers.filter(item => !item.matchToUserId),
      approved = new Set(candidateIds),
      approvedReactivations = new Set(reactivationUserIds),
      selectedArchiveIds = new Set(archiveIds),
      automaticZipIds = automaticDatabaseCompressionCandidateIds(
        pendingSync.zipCandidates,
        pendingSync.candidates,
        approved,
        newDiscoveries.map(item => item.record)
      ),
      selectedZipIds = new Set([...zipIds, ...automaticZipIds]),
      selectedReworkIds = new Set(reworkIds),
      collisionChoices = new Map(collisionResolutions.map(item => [item.id, item.keep])),
      selectedCollisions = pendingSync.collisionCandidates.filter(candidate =>
        collisionChoices.has(candidate.id)
      ),
      selectedArchives = distinctByPath(
        pendingSync.archiveCandidates.filter(candidate => selectedArchiveIds.has(candidate.id))
      ),
      selectedZips = distinctByPath(
        pendingSync.zipCandidates.filter(candidate => selectedZipIds.has(candidate.id))
      ),
      selectedRework = distinctByPath(
        pendingSync.reworkCandidates.filter(candidate => selectedReworkIds.has(candidate.id))
      );
    for (const userId of approvedReactivations) {
      const candidate = pendingSync.reactivationCandidates.find(item => item.userId === userId);
      if (!candidate || !approved.has(candidate.candidateId)) {
        notify(
          'A reactivation requires approval of its newer active SAAR. Review the reactivation item and try again.',
          'warning'
        );
        return;
      }
    }
    if (
      selectedArchives.some(
        candidate => candidate.requiresCandidateId && !approved.has(candidate.requiresCandidateId)
      )
    ) {
      notify(
        'Approve the newer current file before moving its older duplicates to the organization Archive folder.',
        'warning'
      );
      return;
    }
    const byUser = new Map<string, SyncCandidate[]>();
    for (const candidate of pendingSync.candidates)
      if (approved.has(candidate.id)) {
        const list = byUser.get(candidate.userId);
        if (list) list.push(candidate);
        else byUser.set(candidate.userId, [candidate]);
      }
    for (const [userId, matches] of byUser) {
      const organizations = new Set(
        matches.map(match => match.organization).filter((value): value is string => !!value)
      );
      if (organizations.size > 1) {
        const user = pendingSync.users.find(item => item.id === userId);
        notify(
          `Conflicting organization tags were selected for ${user?.last}, ${user?.first}. Deselect the incorrect filename before applying.`,
          'warning',
          'Conflicting Organizations'
        );
        return;
      }
    }
    const requestedActionCount =
        approved.size +
        approvedReactivations.size +
        discoveredUsers.length +
        pendingSync.disabledStatusUpdates.length +
        selectedCollisions.length +
        selectedRework.length +
        selectedZips.length +
        selectedArchives.length,
      actionTotal =
        matchedDiscoveries.length +
        selectedCollisions.length +
        selectedRework.length +
        selectedZips.length +
        selectedArchives.length +
        1;
    let processedActions = 0;
    syncInProgress.current = true;
    lastActivity.current = Date.now();
    setSyncRunning(true);
    let finishLauncherOperation: (() => void) | undefined;
    startProcessing('Apply Verified Sync', 'Preparing Selected Actions', actionTotal, 'actions');
    try {
      finishLauncherOperation = await startLauncherProtectedOperation();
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
      const reworked: string[] = [],
        reworkedIds = new Set<string>(),
        reworkFailures: string[] = [];
      await runEvidenceMoveBatches(
        selectedRework,
        batch =>
          withStorageBatchTimeout(
            `Marking ${batch.length} file${batch.length === 1 ? '' : 's'} REWORK`,
            signal => reworkEvidenceBatch(pendingSync.handle, batch, signal)
          ),
        async (candidate, outcome) => {
          try {
            if (!outcome.ok) throw outcome.error;
            reworked.push(outcome.value);
            reworkedIds.add(candidate.id);
          } catch (error) {
            if (error instanceof SessionLeaseLostError) throw error;
            const reported = await reportOperationalError(
              `Sync cleanup could not mark ${candidate.filename} REWORK.`,
              error,
              pendingSync.systemId,
              { fallback: 'Marking the file REWORK failed.' }
            );
            reworkFailures.push(`${candidate.filename}: ${reported.detail}`);
          } finally {
            processedActions++;
            updateProcessing(
              'Marking Correction Files REWORK',
              processedActions,
              actionTotal,
              candidate.filename
            );
          }
        }
      );
      const compressed: string[] = [],
        compressedIds = new Set<string>(),
        compressionFailures: string[] = [],
        compressionNames = new Map<string, string>(),
        compressionResults = new Map<string, { filename: string; path: string }>();
      await runEvidenceMoveBatches(
        selectedZips,
        batch =>
          withStorageBatchTimeout(
            `Compressing ${batch.length} PDF${batch.length === 1 ? '' : 's'}`,
            signal => compressEvidenceBatch(pendingSync.handle, batch, signal)
          ),
        async (candidate, outcome) => {
          try {
            if (!outcome.ok) throw outcome.error;
            const path = outcome.value,
              filename = path.split('/').pop() ?? `${candidate.filename}.zip`;
            compressed.push(path);
            compressedIds.add(candidate.id);
            compressionNames.set(candidate.filename, filename);
            compressionResults.set(scanPathKey(candidate.path), { filename, path });
          } catch (error) {
            if (error instanceof SessionLeaseLostError) throw error;
            const reported = await reportOperationalError(
              `Sync could not automatically compress ${candidate.filename}.`,
              error,
              pendingSync.systemId,
              { fallback: 'Compression failed; the original PDF remains available for review.' }
            );
            compressionFailures.push(`${candidate.filename}: ${reported.detail}`);
          } finally {
            processedActions++;
            updateProcessing(
              'Compressing Verified PDF Evidence',
              processedActions,
              actionTotal,
              candidate.filename
            );
          }
        }
      );
      const moved: string[] = [],
        archiveFailures: string[] = [],
        archivedIds = new Set<string>();
      await runEvidenceMoveBatches(
        selectedArchives,
        batch =>
          withStorageBatchTimeout(
            `Archiving ${batch.length} file${batch.length === 1 ? '' : 's'}`,
            signal => archiveEvidenceBatch(pendingSync.handle, batch, signal)
          ),
        async (candidate, outcome) => {
          try {
            if (!outcome.ok) throw outcome.error;
            moved.push(outcome.value);
            archivedIds.add(candidate.id);
          } catch (error) {
            if (error instanceof SessionLeaseLostError) throw error;
            const reported = await reportOperationalError(
              `Sync cleanup could not archive ${candidate.filename}.`,
              error,
              pendingSync.systemId,
              { fallback: 'Move to the organization Archive folder failed.' }
            );
            archiveFailures.push(`${candidate.filename}: ${reported.detail}`);
          } finally {
            processedActions++;
            updateProcessing(
              'Moving Superseded Evidence to Organization Archive',
              processedActions,
              actionTotal,
              candidate.filename
            );
          }
        }
      );
      const successfulArchives = selectedArchives.filter(candidate =>
          archivedIds.has(candidate.id)
        ),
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
              .filter(
                artifact => !artifact.path || !reworkedPathKeys.has(scanPathKey(artifact.path))
              )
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
      const { structuralUsers } = applySyncReviewToUsers({
        baseUsers,
        byUser,
        collisionWinners,
        compressionNames,
        compressionResults,
        newDiscoveries,
        pendingSync,
        successfulArchives,
        touchedArtifactKeys
      });
      const {
        nextUsers,
        provenanceFailures,
        appliedExistingMatchCount,
        currentEvidence,
        remainingCandidates,
        remainingNewUsers,
        failedNewUserIds,
        appliedCandidateCount,
        appliedNewUserCount,
        successfulReactivationIds,
        remainingReactivationCandidates
      } = await verifyAppliedSyncEvidence({
        actionTotal,
        approved,
        approvedReactivations,
        byUser,
        collisionEvidenceResults,
        collisionResolvedIds,
        collisionWinners,
        compressedIds,
        compressionResults,
        matchedDiscoveryRemaining,
        matchedEvidenceMoves,
        matchedResult,
        newDiscoveries,
        pendingSync,
        processedActions,
        reworkedPathKeys,
        selectedCollisions,
        selectedZips,
        structuralUsers,
        successfulArchives,
        successfulRework,
        touchedArtifactKeys,
        updateProcessing
      });
      updateProcessing('Saving Verified Database and Backup', processedActions, actionTotal);
      setSystems(pendingSync.systems);
      setUsers(nextUsers);
      setSelected(pendingSync.systemId);
      await writeSystemManifest(
        pendingSync.handle,
        pendingSync.systemId,
        pendingSync.systems,
        nextUsers
      );
      let journalFailure = '';
      if (!provenanceFailures.length)
        try {
          await commitSyncRuns(pendingSync.handle, pendingSync.syncRunIds);
        } catch (error) {
          if (error instanceof SessionLeaseLostError) throw error;
          const reported = await reportOperationalError(
            'Sync database saved, but journal finalization needs review.',
            error,
            pendingSync.systemId
          );
          journalFailure = reported.detail;
        }
      processedActions++;
      updateProcessing(
        'Preparing Clean Up From the Completed Scan',
        processedActions,
        actionTotal,
        newDiscoveries.length || appliedExistingMatchCount
          ? `${newDiscoveries.length} newly ingested user record${newDiscoveries.length === 1 ? '' : 's'} and ${appliedExistingMatchCount} operator-confirmed existing profile match${appliedExistingMatchCount === 1 ? '' : 'es'} will be checked against the scanned evidence.`
          : undefined
      );
      const failures = [
          ...(journalFailure ? [journalFailure] : []),
          ...matchedDiscoveryFailures,
          ...provenanceFailures,
          ...collisionFailures,
          ...reworkFailures,
          ...compressionFailures,
          ...archiveFailures
        ],
        remainingEvidence = currentEvidence,
        refreshedActiveEvidence = remainingEvidence.filter(
          item =>
            !insideOrganizationRework(item.path) &&
            !insideArchiveTree(item.path) &&
            !insidePermanentSaarArchive(item.path) &&
            evidenceFilenamePassesStorageGate(
              item.filename,
              organizationFromFolderPath(
                item.path,
                pendingSync.handle.name,
                identityFromFilename(item.filename)
              ),
              pendingSync.systemId
            )
        ),
        remainingCollisions = retainUnfinishedCleanup(
          pendingSync.collisionCandidates,
          collisionResolvedIds
        ),
        remainingRework = retainUnfinishedCleanup(pendingSync.reworkCandidates, reworkedIds),
        unfinishedArchives = retainUnfinishedCleanup(pendingSync.archiveCandidates, archivedIds)
          .filter(
            candidate =>
              !candidate.requiresCandidateId || approved.has(candidate.requiresCandidateId)
          )
          .map(candidate => ({ ...candidate, requiresCandidateId: undefined })),
        detectedArchives = duplicateArchiveCandidates(
          nextUsers,
          refreshedActiveEvidence,
          [],
          pendingSync.handle.name
        ),
        remainingArchives = distinctByPath([...unfinishedArchives, ...detectedArchives]),
        excludedCleanupPaths = [
          ...remainingArchives.map(candidate => candidate.path),
          ...remainingRework.map(candidate => candidate.path),
          ...remainingCollisions.flatMap(candidate => [
            candidate.incoming.path,
            candidate.existing.path
          ])
        ],
        excludedCleanupKeys = new Set(
          excludedCleanupPaths.map(path => path.replaceAll('\\', '/').toUpperCase())
        ),
        unfinishedZips = retainUnfinishedCleanup(pendingSync.zipCandidates, compressedIds).filter(
          candidate => !excludedCleanupKeys.has(candidate.path.replaceAll('\\', '/').toUpperCase())
        ),
        detectedZips = selectLoosePdfCleanupCandidates(
          refreshedActiveEvidence,
          nextUsers,
          (item, user) =>
            filenameIdentityMatches(item.filename, user) &&
            requiredKinds(user).some(kind =>
              filenameMatchesKind(item.filename, kind, user.systemId)
            ),
          excludedCleanupPaths,
          item => insideActiveOrganizationFolder(item.path, pendingSync.handle.name)
        ).map(item => ({
          id: `zip:${item.id}`,
          filename: item.filename,
          path: item.path,
          ref: item.ref
        })),
        remainingZips = distinctByPath([...unfinishedZips, ...detectedZips]),
        remainingCount =
          remainingArchives.length +
          remainingZips.length +
          remainingRework.length +
          remainingCollisions.length,
        remainingUpdateCount = remainingCandidates.length + remainingNewUsers.length,
        remainingReviewCount = remainingCount + remainingUpdateCount,
        continueToCleanup = remainingCount > 0;
      updateHealth(pendingSync.systemId, { lastSync: new Date().toISOString() });
      const missingEmailUsers = newDiscoveries.filter(
        item =>
          !failedNewUserIds.has(item.record.id) &&
          item.missingOfficialEmail &&
          !item.record.email.trim()
      ).length;
      warnAuditFailure(
        await appendAudit(
          `${syncModeLabel(pendingSync.mode).toUpperCase()} APPLY: applied ${appliedCandidateCount} independently verified artifact updates, ${appliedExistingMatchCount} operator-confirmed existing profile matches, and ${appliedNewUserCount} discovered users; ${missingEmailUsers} successfully committed discovered user${missingEmailUsers === 1 ? ' requires' : 's require'} manual Official Email entry; deferred ${remainingUpdateCount} update${remainingUpdateCount === 1 ? '' : 's'} after per-file verification failure; operator approved ${successfulReactivationIds.size} account reactivation${successfulReactivationIds.size === 1 ? '' : 's'} backed by a newer verified active SAAR; resolved ${collisionResolvedIds.size} evidence filename collisions; applied ${pendingSync.disabledStatusUpdates.length} disabled account status update${pendingSync.disabledStatusUpdates.length === 1 ? '' : 's'} from the newest dated SAAR; moved ${reworked.length} correction evidence file${reworked.length === 1 ? '' : 's'} to REWORK filenames in their organization folders, extracting invalid ZIPs to loose PDFs; compressed ${compressed.length} verified loose PDFs selected by the operator or required for database ingestion and removed their source PDFs after ZIP verification; moved ${moved.length} operator-selected duplicate or superseded files to organization Archive folders; automatically re-evaluated first-scan evidence after user ingestion; deferred ${remainingCount} cleanup actions; ${pendingSync.unmatched.length} unmatched and ${pendingSync.rejected.length} rejected evidence files; scanned ${pendingSync.scanned} files in ${pendingSync.scanDurationMs} milliseconds`,
          pendingSync.systemId
        )
      );
      const remainingSync = remainingReviewCount
          ? {
              ...pendingSync,
              baseSaveGeneration: saveGenerations.current(pendingSync.systemId),
              users: nextUsers,
              evidence: remainingEvidence,
              candidates: remainingCandidates,
              newUsers: remainingNewUsers,
              disabledStatusUpdates: [],
              reactivationCandidates: remainingReactivationCandidates,
              collisionCandidates: remainingCollisions,
              archiveCandidates: remainingArchives,
              zipCandidates: remainingZips,
              reworkCandidates: remainingRework,
              rejected: pendingSync.rejected.filter(
                item => !item.path || !reworkedIds.has(`rework:${item.path}`)
              )
            }
          : null,
        reopenCleanupReview =
          provenanceFailures.length > 0 ||
          matchedDiscoveryFailures.length > 0 ||
          shouldReopenCleanupReview(requestedActionCount, remainingCount);
      rememberSyncReview(pendingSync.systemId, remainingSync, pendingSync.systems, nextUsers);
      if (remainingSync) pendingSyncBySystem.current.set(pendingSync.systemId, remainingSync);
      else pendingSyncBySystem.current.delete(pendingSync.systemId);
      setPendingSync(remainingSync);
      setModal(reopenCleanupReview ? 'sync-review' : null);
      setSyncText(
        `Applied ${appliedCandidateCount + appliedExistingMatchCount + appliedNewUserCount + pendingSync.disabledStatusUpdates.length + successfulReactivationIds.size + collisionResolvedIds.size} Updates`
      );
      setTimeout(() => setSyncText('Sync'), 2200);
      const completedCleanUp =
          reworked.length + compressed.length + moved.length + collisionResolvedIds.size,
        completionPhase = failures.length
          ? 'Completed With Review Items'
          : continueToCleanup
            ? reopenCleanupReview
              ? 'Verified Sync Complete · Clean Up Ready'
              : 'Review Finished · Clean Up Deferred'
            : 'Verified Sync Complete';
      finishProcessing(
        completionPhase,
        processedActions,
        actionTotal,
        `${appliedCandidateCount} artifact update${appliedCandidateCount === 1 ? '' : 's'}, ${appliedExistingMatchCount} operator-confirmed existing profile match${appliedExistingMatchCount === 1 ? '' : 'es'}, ${appliedNewUserCount} new user${appliedNewUserCount === 1 ? '' : 's'}, ${pendingSync.disabledStatusUpdates.length} disabled status update${pendingSync.disabledStatusUpdates.length === 1 ? '' : 's'}, ${successfulReactivationIds.size} operator-approved reactivation${successfulReactivationIds.size === 1 ? '' : 's'}, and ${completedCleanUp} clean-up action${completedCleanUp === 1 ? '' : 's'} completed.${remainingUpdateCount ? ` ${remainingUpdateCount} failed evidence update${remainingUpdateCount === 1 ? ' remains' : 's remain'} available for retry without rescanning.` : ''}${continueToCleanup ? ` ${remainingCount} clean-up action${remainingCount === 1 ? ' is' : 's are'} ready from the main Clean Up button.` : ''}${failures.length ? ` ${failures.length} independent action${failures.length === 1 ? '' : 's'} needs follow-up review.` : ''}`
      );
      if (failures.length)
        notify(
          `${appliedCandidateCount} artifact update(s), ${appliedExistingMatchCount} existing profile match(es), ${appliedNewUserCount} new user(s), ${successfulReactivationIds.size} reactivation(s), and ${completedCleanUp} clean-up action(s) completed. ${failures.length} independent action(s) need follow-up review; the remaining review is still available:\n\n${failures.join('\n')}`,
          'warning',
          'Sync Completed With Review Items'
        );
    } catch (error) {
      const failedSystemId = pendingSync.systemId;
      pendingSyncBySystem.current.set(failedSystemId, pendingSync);
      setPendingSync(pendingSync);
      setSyncText('Sync');
      if (error instanceof SessionLeaseLostError) {
        setSessionState('blocked');
        setSessionMessage(
          'Verified Sync paused after the exclusive folder session was lost. Reconnect to resume the preserved review; completed file actions remain recoverable and will be reconciled.'
        );
        const reported = await reportOperationalError(
          'Verified Sync paused after session lease loss.',
          error,
          failedSystemId,
          { audit: false, fallback: 'The exclusive folder session was lost.' }
        );
        setModal(null);
        failProcessing(
          'Verified Sync Paused',
          `${reported.message} The current Sync review was preserved so the remaining actions can be resumed after reconnection.`
        );
        return;
      }
      const reported = await showOperationalError(
        'Verified Sync update failed.',
        error,
        failedSystemId,
        { fallback: 'The verified Sync updates could not be applied.' }
      );
      setModal('sync-review');
      failProcessing(
        'Verified Sync Failed',
        `${reported.message} The current Sync review and Clean Up actions were preserved. Deselect or resolve the failed update, then continue other actions without rescanning.`
      );
    } finally {
      finishLauncherOperation?.();
      syncInProgress.current = false;
      lastActivity.current = Date.now();
      setSyncRunning(false);
    }
  }

  return { syncMapped, applyVerifiedSync };
}
