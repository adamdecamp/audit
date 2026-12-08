import {
  applyEvidenceRename,
  insideOrganizationRework,
  insidePermanentSaarArchive,
  normalizeEvidenceDate,
  normalizeEvidenceDateBatch,
  withStorageBatchTimeout,
  type ReworkRetentionResult
} from './evidence-storage.ts';
import {
  renamerCandidateLimit,
  renamerReadConcurrency,
  scanPathKey,
  withStorageMutationTimeout
} from './system-storage.ts';
import type {
  CollisionStage,
  ReworkCandidate,
  ScannedEvidence,
  ScanRejection,
  StorageRoot
} from '../application/tracker-workflow-types.ts';
import {
  documentNeedsFilenameNormalization,
  insideArchiveTree,
  normalizeFilenameOrganization,
  organizationFromFolderPath
} from '../application/document-renamer-utils.ts';
import {
  artifactKindFromFilename,
  canonicalEvidenceFilename,
  evidenceFilenamePassesStorageGate,
  filenameMatchesKind,
  identityFromFilename,
  legacy8570MemoFilename,
  looksLikeEvidenceFilename,
  normalizeFilenameDate,
  zipFilenameNeedsRework
} from '../lib/filename-utils.ts';
import { acceptsEvidenceExtension } from '../application/evidence-validation.ts';
import { withoutReworkMarker } from '../lib/rework-marker.ts';
import type { SyncMode } from '../lib/sync-mode-utils.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import { errorAuditAction, errorDetail } from '../lib/error-utils.ts';
import { runEvidenceMoveBatches } from '../application/evidence-move-batch.ts';
import { shouldReadPdfForFilenameNormalization } from '../lib/sync-mode-utils.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { analyzeRenamerPdf } from './renamer-analysis.ts';
import { renamerProposalState } from '../application/renamer-review-service.ts';
import type { SyncScanResult, SyncSessionContext } from './sync-session.ts';
import type { UserRecord } from '../domain/tracker-models.ts';

/** What renameSyncEvidence uses from syncMapped. */
export type RenameSyncEvidenceInput = {
  controller: AbortController;
  h: StorageRoot;
  legacyImport: boolean;
  recognitionAliases: SyncSessionContext['recognitionAliases'];
  retention: ReworkRetentionResult;
  scanResult: SyncScanResult;
  sourceUsers: UserRecord[];
  syncDigests: SyncSessionContext['syncDigests'];
  syncMode: SyncMode;
  systemId: string;
  updateProcessing: SyncSessionContext['updateProcessing'];
};

/**
 * Sync's renames: records the files rework retention moved, sets aside invalid ZIP files, applies filename
 * normalization and the Document Renamer's rules, and queues any renames that would collide. Returns what later
 * stages need: the paths renamed or set aside, the audits and failures to record, the collision queue, and the
 * Rework validation tracker. Moved unchanged from syncMapped.
 */
export async function renameSyncEvidence(input: RenameSyncEvidenceInput) {
  const {
    controller,
    h,
    legacyImport,
    recognitionAliases,
    retention,
    scanResult,
    sourceUsers,
    syncDigests,
    syncMode,
    systemId,
    updateProcessing
  } = input;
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
  const reworkValidatedPaths = new Set(
      [...scanResult.evidence, ...scanResult.rejected].flatMap(item =>
        item.path && insideOrganizationRework(item.path) ? [scanPathKey(item.path)] : []
      )
    ),
    trackReworkValidation = (result: Pick<SyncScanResult, 'evidence' | 'rejected'>) => {
      for (const item of [...result.evidence, ...result.rejected])
        if (item.path && insideOrganizationRework(item.path))
          reworkValidatedPaths.add(scanPathKey(item.path));
    };
  const invalidZipCorrections: ReworkCandidate[] = scanResult.evidence
      .filter(item => {
        if (
          insidePermanentSaarArchive(item.path) ||
          insideOrganizationRework(item.path) ||
          !/\.zip$/i.test(item.filename)
        )
          return false;
        const folderOrganization = organizationFromFolderPath(
          item.path,
          h.name,
          identityFromFilename(item.filename)
        );
        return (
          zipFilenameNeedsRework(item.filename, folderOrganization, systemId) &&
          !canonicalEvidenceFilename(item.filename, folderOrganization, systemId)
        );
      })
      .map(item => ({
        id: `rework:${item.id}`,
        filename: item.filename,
        path: item.path,
        reason:
          'Invalid ZIP filename: the compressed evidence is missing or has ambiguous Last Name, First Name, organization, artifact type, or complete date metadata. Extract its PDF to Rework for manual correction.',
        ref: item.ref
      })),
    invalidZipPaths = new Set(invalidZipCorrections.map(candidate => scanPathKey(candidate.path)));
  const normalizableByPath = new Map<string, ScannedEvidence>();
  for (const item of scanResult.evidence)
    if (!insidePermanentSaarArchive(item.path) && !invalidZipPaths.has(scanPathKey(item.path)))
      normalizableByPath.set(scanPathKey(item.path), item);
  for (const rejected of scanResult.rejected)
    if (
      (legacyImport || !rejected.unchanged) &&
      rejected.path &&
      !insidePermanentSaarArchive(rejected.path) &&
      !invalidZipPaths.has(scanPathKey(rejected.path)) &&
      rejected.ref &&
      acceptsEvidenceExtension(rejected.filename) &&
      looksLikeEvidenceFilename(rejected.filename, systemId)
    )
      normalizableByPath.set(scanPathKey(rejected.path), {
        id: rejected.path,
        path: rejected.path,
        filename: withoutReworkMarker(rejected.filename),
        ref: rejected.ref,
        unchanged: rejected.unchanged
      });
  const filenameRenames = Array.from(normalizableByPath.values())
    .filter(item => !legacy8570MemoFilename(item.filename))
    .map(item => {
      const dateNormalization = normalizeFilenameDate(item.filename),
        dated = dateNormalization?.normalized ?? item.filename,
        identity = identityFromFilename(item.filename),
        deferSaarOrganization =
          filenameMatchesKind(item.filename, 'SAAR') &&
          (!identity ||
            ['LAST', 'FIRST'].includes(identity.last.toUpperCase()) ||
            ['LAST', 'FIRST'].includes(identity.first.toUpperCase())),
        folderOrganization = organizationFromFolderPath(item.path, h.name),
        organizationNormalization =
          deferSaarOrganization || !identity || !artifactKindFromFilename(dated, systemId)
            ? undefined
            : normalizeFilenameOrganization(dated, folderOrganization),
        fallbackTarget = organizationNormalization?.normalized ?? dated,
        canonicalTarget =
          deferSaarOrganization || !identity
            ? undefined
            : canonicalEvidenceFilename(fallbackTarget, folderOrganization, systemId),
        target = canonicalTarget ?? fallbackTarget,
        reasons = [
          dateNormalization?.changed ? 'date' : '',
          organizationNormalization?.changed ? 'organization folder' : '',
          canonicalTarget && canonicalTarget.toUpperCase() !== fallbackTarget.toUpperCase()
            ? 'canonical artifact format'
            : ''
        ].filter(Boolean);
      return { item, target, folderOrganization, reasons };
    })
    .filter(
      entry =>
        entry.reasons.length > 0 && entry.target.toUpperCase() !== entry.item.filename.toUpperCase()
    );
  const normalizationCollisionPaths = new Set<string>(),
    normalizedSourcePaths = new Set<string>(),
    collisionDrafts: {
      stage: CollisionStage;
      incoming: ScannedEvidence;
      targetPath: string;
      targetFilename: string;
      targetFolder?: string;
    }[] = [],
    normalizationAudits: string[] = [],
    normalizationFailures: ScanRejection[] = [],
    renamedForVerification: ScannedEvidence[] = [];
  let renamedDuringSync = 0;
  // A REWORK-marked file whose unmarked name now passes every storage rule loses the marker and is filed like new intake.
  for (const item of scanResult.evidence.filter(
    entry =>
      insideOrganizationRework(entry.path) &&
      evidenceFilenamePassesStorageGate(
        entry.filename,
        organizationFromFolderPath(entry.path, h.name, identityFromFilename(entry.filename)),
        systemId
      )
  )) {
    throwIfSyncCancelled(controller.signal);
    const previousPath = item.path;
    try {
      const result = await withStorageMutationTimeout(
        `Clearing REWORK from ${item.filename}`,
        () => normalizeEvidenceDate(h, item, item.filename),
        controller.signal
      );
      if (result.collisionPath)
        throw new Error(
          `${result.collisionPath} already exists, so the corrected file keeps its REWORK marker.`
        );
      applyEvidenceRename(item, result);
      normalizationAudits.push(
        `CLEAR REWORK MARKER: ${previousPath} renamed to ${result.path} after passing every storage rule`
      );
    } catch (error) {
      if (error instanceof SessionLeaseLostError) throw error;
      scanResult.evidence = scanResult.evidence.filter(entry => entry !== item);
      normalizationFailures.push({
        filename: previousPath.split('/').pop() ?? item.filename,
        path: previousPath,
        ref: item.ref,
        reason: `REWORK marker kept: ${errorDetail(error, 'The corrected file could not be renamed.')}`
      });
      normalizationAudits.push(
        errorAuditAction(
          `Clearing the REWORK marker failed for ${previousPath}.`,
          errorDetail(error, 'The corrected file could not be renamed.')
        )
      );
    }
  }
  const queueCollision = (
    stage: CollisionStage,
    incoming: ScannedEvidence,
    targetPath: string,
    targetFilename: string,
    targetFolder?: string
  ) => {
    const incomingPath = scanPathKey(incoming.path),
      target = scanPathKey(targetPath);
    normalizationCollisionPaths.add(incomingPath);
    if (
      !collisionDrafts.some(
        item =>
          scanPathKey(item.incoming.path) === incomingPath &&
          scanPathKey(item.targetPath) === target
      )
    )
      collisionDrafts.push({ stage, incoming, targetPath, targetFilename, targetFolder });
  };
  if (filenameRenames.length)
    await runEvidenceMoveBatches(
      filenameRenames,
      batch =>
        withStorageBatchTimeout(
          `Normalizing ${batch.length} evidence filename${batch.length === 1 ? '' : 's'}`,
          signal =>
            normalizeEvidenceDateBatch(
              h,
              batch.map(entry => ({ candidate: entry.item, target: entry.target })),
              signal
            ),
          controller.signal
        ),
      (entry, outcome, index) => {
        updateProcessing(
          'Normalizing Evidence Filenames',
          index + 1,
          filenameRenames.length,
          `${entry.item.filename} → ${entry.target}`,
          'files'
        );
        const previousPath = entry.item.path;
        try {
          if (!outcome.ok) throw outcome.error;
          const result = outcome.value;
          if (result.collisionPath)
            queueCollision(
              'Filename Normalization',
              entry.item,
              result.collisionPath,
              entry.target
            );
          else {
            normalizedSourcePaths.add(scanPathKey(previousPath));
            normalizationAudits.push(
              `NORMALIZE EVIDENCE FILENAME: ${previousPath} renamed to ${result.path}; normalized ${entry.reasons.join(' and ')}; organization ${entry.folderOrganization}`
            );
            applyEvidenceRename(entry.item, result);
            renamedDuringSync++;
            renamedForVerification.push(entry.item);
          }
        } catch (error) {
          throwIfSyncCancelled(controller.signal);
          const detail = errorDetail(error, 'The evidence filename could not be normalized.');
          normalizationFailures.push({
            filename: entry.item.filename,
            path: previousPath,
            ref: entry.item.ref,
            reason: `Normalization failed: ${detail}`
          });
          normalizationAudits.push(
            errorAuditAction(`Evidence filename normalization failed for ${previousPath}.`, detail)
          );
          console.warn(`Evidence filename normalization failed for ${previousPath}`, error);
        }
      },
      { beforeBatch: () => throwIfSyncCancelled(controller.signal) }
    );
  const syncRenamerCandidates = scanResult.evidence
    .filter(
      item =>
        shouldReadPdfForFilenameNormalization(syncMode, item.unchanged) &&
        !item.encryptedPdf &&
        !insideArchiveTree(item.path) &&
        !insidePermanentSaarArchive(item.path) &&
        !normalizationCollisionPaths.has(scanPathKey(item.path)) &&
        /\.pdf$/i.test(item.filename) &&
        documentNeedsFilenameNormalization(item.filename, item.path, h.name, systemId)
    )
    .slice(0, renamerCandidateLimit);
  if (syncRenamerCandidates.length) {
    updateProcessing(
      'Reading Nonstandard PDF Names and Dates',
      0,
      syncRenamerCandidates.length,
      `Applying the Document Renamer rules to up to ${renamerReadConcurrency} PDFs at a time.`,
      'files'
    );
    const analyzed = await mapWithConcurrency(
        syncRenamerCandidates,
        renamerReadConcurrency,
        candidate =>
          analyzeRenamerPdf(candidate, sourceUsers, h.name, recognitionAliases, controller.signal),
        {
          signal: controller.signal,
          onCompleted: (completed, total, index) =>
            updateProcessing(
              'Reading Nonstandard PDF Names and Dates',
              completed,
              total,
              syncRenamerCandidates[index].filename,
              'files'
            )
        }
      ),
      items = analyzed.map(result => result.item),
      plan = renamerProposalState(items);
    for (const result of analyzed)
      if (result.auditDetail) {
        normalizationFailures.push({
          filename: result.item.filename,
          path: result.item.path,
          ref: result.item.ref,
          reason: `Document Renamer analysis skipped: ${result.auditDetail}`
        });
        normalizationAudits.push(
          errorAuditAction(
            `Sync Document Renamer PDF analysis skipped ${result.item.path}.`,
            result.auditDetail
          )
        );
      }
    const eligible = items.filter(item => {
      const target = plan.targets.get(item.id);
      return (
        item.confidence === 'High' &&
        !!target &&
        target.toUpperCase() !== item.filename.toUpperCase() &&
        !plan.duplicateIds.has(item.id)
      );
    });
    await runEvidenceMoveBatches(
      eligible,
      batch =>
        withStorageBatchTimeout(
          `Renaming ${batch.length} PDF${batch.length === 1 ? '' : 's'}`,
          signal =>
            normalizeEvidenceDateBatch(
              h,
              batch.map(item => ({ candidate: item, target: plan.targets.get(item.id)! })),
              signal
            ),
          controller.signal
        ),
      (item, outcome, index) => {
        const target = plan.targets.get(item.id)!,
          previousPath = item.path;
        try {
          if (!outcome.ok) throw outcome.error;
          const result = outcome.value;
          syncDigests.current.forget(previousPath);
          syncDigests.current.forget(result.path);
          if (result.collisionPath)
            queueCollision('Filename Normalization', item, result.collisionPath, target);
          else {
            normalizedSourcePaths.add(scanPathKey(previousPath));
            normalizationAudits.push(
              `SYNC DOCUMENT RENAMER: ${previousPath} renamed to ${result.path}; content-based document type, identity, authoritative organization, and date rules passed; SHA-256 verified`
            );
            applyEvidenceRename(item, result);
            const source = scanResult.evidence.find(
              candidate =>
                candidate.id === item.id ||
                scanPathKey(candidate.path) === scanPathKey(previousPath)
            );
            if (source && source !== item) applyEvidenceRename(source, result);
            renamedDuringSync++;
            renamedForVerification.push(source ?? item);
          }
        } catch (error) {
          throwIfSyncCancelled(controller.signal);
          const detail = errorDetail(error, 'The Document Renamer rule could not rename this PDF.');
          normalizationFailures.push({
            filename: item.filename,
            path: previousPath,
            ref: item.ref,
            reason: `Document Renamer rename failed: ${detail}`
          });
          normalizationAudits.push(
            errorAuditAction(`Sync Document Renamer rename failed for ${previousPath}.`, detail)
          );
        }
        updateProcessing(
          'Applying Document Renamer Rules',
          index + 1,
          eligible.length,
          item.filename,
          'files'
        );
      },
      { beforeBatch: () => throwIfSyncCancelled(controller.signal) }
    );
  }
  return {
    collisionDrafts,
    invalidZipCorrections,
    invalidZipPaths,
    normalizationAudits,
    normalizationCollisionPaths,
    normalizationFailures,
    normalizedSourcePaths,
    queueCollision,
    renamedDuringSync,
    renamedForVerification,
    reworkValidatedPaths,
    trackReworkValidation
  };
}
