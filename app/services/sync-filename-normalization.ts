import {
  type CollisionStage,
  type ReworkCandidate,
  type ScanRejection,
  type ScannedEvidence,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import {
  applyEvidenceRename,
  insideOrganizationRework,
  insidePermanentSaarArchive,
  normalizeEvidenceDate,
  normalizeEvidenceDateBatch,
  withStorageBatchTimeout
} from './evidence-storage.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { acceptsEvidenceExtension } from '../application/evidence-validation.ts';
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
import { scanPathKey, withStorageMutationTimeout } from './system-storage.ts';
import {
  normalizeFilenameOrganization,
  organizationFromFolderPath
} from '../application/document-renamer-utils.ts';
import { errorAuditAction, errorDetail } from '../lib/error-utils.ts';
import { runEvidenceMoveBatches } from '../application/evidence-move-batch.ts';
import { withoutReworkMarker } from '../lib/rework-marker.ts';

import {
  type CollisionDraft,
  type SyncScanResult,
  type UpdateProcessing
} from './sync-phase-types.ts';

/** What the filename normalization step reads from the Sync in progress. */
export type NormalizeSyncFilenamesInput = {
  controller: AbortController;
  h: StorageRoot;
  legacyImport: boolean;
  scanResult: SyncScanResult;
  systemId: string;
  updateProcessing: UpdateProcessing;
};

/**
 * The Sync's filename normalization step: finds ZIPs that need correction, clears REWORK markers from files that
 * now pass, and renames evidence to its normalized filename, recording collisions for review. Moved unchanged
 * out of syncMapped.
 */
export async function normalizeSyncFilenames(input: NormalizeSyncFilenamesInput) {
  const { controller, h, legacyImport, scanResult, systemId, updateProcessing } = input;
  const reworkValidatedPaths = new Set(
      [...scanResult.evidence, ...scanResult.rejected].flatMap(item =>
        item.path && insideOrganizationRework(item.path) ? [scanPathKey(item.path)] : []
      )
    ),
    trackReworkValidation = (result: SyncScanResult) => {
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
    collisionDrafts: CollisionDraft[] = [],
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
  return {
    normalizationAudits,
    normalizationCollisionPaths,
    normalizationFailures,
    normalizedSourcePaths,
    queueCollision,
    renamedDuringSync,
    renamedForVerification,
    trackReworkValidation,
    collisionDrafts,
    invalidZipPaths,
    invalidZipCorrections,
    reworkValidatedPaths
  };
}
