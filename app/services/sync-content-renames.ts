import {
  type ScanRejection,
  type ScannedEvidence,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import { type RecognitionAlias, type UserRecord } from '../domain/tracker-models.ts';
import {
  applyEvidenceRename,
  insidePermanentSaarArchive,
  normalizeEvidenceDateBatch,
  withStorageBatchTimeout
} from './evidence-storage.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { type SyncMode, shouldReadPdfForFilenameNormalization } from '../lib/sync-mode-utils.ts';
import { analyzeRenamerPdf } from './renamer-analysis.ts';
import { renamerCandidateLimit, renamerReadConcurrency, scanPathKey } from './system-storage.ts';
import {
  documentNeedsFilenameNormalization,
  insideArchiveTree
} from '../application/document-renamer-utils.ts';
import { errorAuditAction, errorDetail } from '../lib/error-utils.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { renamerProposalState } from '../application/renamer-review-service.ts';
import { runEvidenceMoveBatches } from '../application/evidence-move-batch.ts';

import { type SyncSessionContext } from './sync-session.ts';
import {
  type QueueCollision,
  type SyncScanResult,
  type UpdateProcessing
} from './sync-phase-types.ts';

/** What the content rename step reads from the Sync in progress. */
export type RenameSyncEvidenceFromContentInput = {
  controller: AbortController;
  h: StorageRoot;
  normalizationAudits: string[];
  normalizationCollisionPaths: Set<string>;
  normalizationFailures: ScanRejection[];
  normalizedSourcePaths: Set<string>;
  queueCollision: QueueCollision;
  recognitionAliases: RecognitionAlias[];
  renamedDuringSync: number;
  renamedForVerification: ScannedEvidence[];
  scanResult: SyncScanResult;
  sourceUsers: UserRecord[];
  syncDigests: SyncSessionContext['syncDigests'];
  syncMode: SyncMode;
  systemId: string;
  updateProcessing: UpdateProcessing;
};

/**
 * The Sync's content rename step: reads PDFs whose names may be wrong (only changed files in Daily Sync) and
 * renames those whose content shows the correct name. Moved unchanged out of syncMapped; it returns the rename
 * count.
 */
export async function renameSyncEvidenceFromContent(input: RenameSyncEvidenceFromContentInput) {
  const {
    controller,
    h,
    normalizationAudits,
    normalizationCollisionPaths,
    normalizationFailures,
    normalizedSourcePaths,
    queueCollision,
    recognitionAliases,
    renamedForVerification,
    scanResult,
    sourceUsers,
    syncDigests,
    syncMode,
    systemId,
    updateProcessing
  } = input;
  let { renamedDuringSync } = input;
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
              syncRenamerCandidates[index]?.filename,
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
  return { renamedDuringSync };
}
