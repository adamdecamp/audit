import {
  type EvidenceHandle,
  type ScannedEvidence,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import { type SystemRecord } from '../domain/tracker-models.ts';
import {
  applyEvidenceRename,
  insideOrganizationRework,
  insidePermanentSaarArchive,
  organizeEvidenceBatch,
  withStorageBatchTimeout
} from './evidence-storage.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import {
  artifactStorageFolder,
  evidenceFilenamePassesStorageGate,
  filenameMatchesKind,
  identityFromFilename,
  legacy8570MemoFilename,
  organizationArtifactStorageFolder
} from '../lib/filename-utils.ts';
import { appendAudits } from './storage-session.ts';
import { distinctByPath } from '../lib/cleanup-utils.ts';
import { scanPathKey, warnAuditFailure } from './system-storage.ts';
import {
  insideArchiveTree,
  organizationFromFolderPath
} from '../application/document-renamer-utils.ts';
import { errorAuditAction, errorDetail } from '../lib/error-utils.ts';
import {
  keepScanAfterRenames,
  renamedEvidenceNeedsRescan
} from '../application/renamed-evidence.ts';
import { runEvidenceMoveBatches } from '../application/evidence-move-batch.ts';

import { type createSyncScan } from './sync-scan.ts';
import {
  type QueueCollision,
  type SyncScanResult,
  type UpdateProcessing
} from './sync-phase-types.ts';

/** What the Rework promotion step reads from the Sync in progress. */
export type PromoteCorrectedReworkInput = {
  controller: AbortController;
  forceFull: boolean;
  h: StorageRoot;
  legacyImport: boolean;
  normalizationCollisionPaths: Set<string>;
  organization: string | undefined;
  queueCollision: QueueCollision;
  scan: ReturnType<typeof createSyncScan>;
  scanProgress: (processed: number, total?: number, filename?: string) => void;
  scanRelative: string;
  scanReport: { lastReported: number };
  scanResult: SyncScanResult;
  scanRoot: StorageRoot;
  sourceSystem: SystemRecord;
  syncKinds: string[];
  syncRunIds: string[];
  systemId: string;
  trackReworkValidation: (result: SyncScanResult) => void;
  updateProcessing: UpdateProcessing;
};

/**
 * The Sync's Rework promotion step: files evidence that now passes every rule from Rework, or from the wrong
 * organization folder, into its organization's active folder, then rescans when the moves could change what the
 * scan found. Moved unchanged out of syncMapped; it returns the current scan result.
 */
export async function promoteCorrectedRework(input: PromoteCorrectedReworkInput) {
  const {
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
    scanRoot,
    sourceSystem,
    syncKinds,
    syncRunIds,
    systemId,
    trackReworkValidation,
    updateProcessing
  } = input;
  let { scanResult } = input;
  const promotedSourcePaths = new Set<string>(),
    organizationFailurePaths = new Set<string>(),
    organizationMoves = scanResult.evidence
      .filter(
        item =>
          !insidePermanentSaarArchive(item.path) &&
          !normalizationCollisionPaths.has(scanPathKey(item.path))
      )
      .map(item => {
        const folderOrganization = organizationFromFolderPath(
            item.path,
            h.name,
            identityFromFilename(item.filename)
          ),
          legacy8570 = legacy8570MemoFilename(item.filename);
        if (
          !legacy8570 &&
          !evidenceFilenamePassesStorageGate(item.filename, folderOrganization, systemId)
        )
          return;
        const kind = legacy8570
            ? '8140 Cert Memo'
            : syncKinds.find(candidate => filenameMatchesKind(item.filename, candidate, systemId)),
          folder = kind && artifactStorageFolder(kind),
          canonicalFolder = folder && organizationArtifactStorageFolder(folder, folderOrganization);
        return folder && canonicalFolder
          ? { item, kind: kind!, folder, canonicalFolder }
          : undefined;
      })
      .filter(
        (
          entry
        ): entry is {
          item: ScannedEvidence;
          kind: string;
          folder: string;
          canonicalFolder: string;
        } =>
          !!entry &&
          entry.item.path.replaceAll('\\', '/').split('/').slice(0, -1).at(-1)?.toUpperCase() !==
            entry.canonicalFolder.toUpperCase()
      ),
    organizationAudits: string[] = [],
    promotedForVerification: ScannedEvidence[] = [];
  let promotedRework = 0;
  if (organizationMoves.length) {
    updateProcessing(
      'Organizing Evidence by Document Type',
      0,
      organizationMoves.length,
      'Corrected evidence that passes every rule loses its REWORK marker; accepted active evidence is organized by document type.',
      'files'
    );
    await runEvidenceMoveBatches(
      organizationMoves,
      batch =>
        withStorageBatchTimeout(
          `Organizing ${batch.length} evidence file${batch.length === 1 ? '' : 's'}`,
          signal =>
            organizeEvidenceBatch(
              h,
              batch.map(entry => ({ candidate: entry.item, folder: entry.folder })),
              signal
            ),
          controller.signal
        ),
      (entry, outcome, index) => {
        const source = entry.item.path,
          fromRework = insideOrganizationRework(source);
        try {
          if (!outcome.ok) throw outcome.error;
          const result = outcome.value;
          if (result.collisionPath) {
            queueCollision(
              'Document-Type Organization',
              entry.item,
              result.collisionPath,
              entry.item.filename,
              entry.folder
            );
            organizationAudits.push(
              `COLLISION REVIEW: ${source} and ${result.collisionPath} resolve to the same document-type destination; both files preserved`
            );
          } else if (result.path !== source) {
            promotedSourcePaths.add(scanPathKey(source));
            applyEvidenceRename(entry.item, result);
            if (fromRework) {
              promotedRework++;
              promotedForVerification.push(entry.item);
            }
            organizationAudits.push(
              `${fromRework ? 'PROMOTE REWORK CORRECTION' : 'ORGANIZE EVIDENCE'}: ${source} moved to ${result.path}; document type ${entry.kind}; strict filename gate and SHA-256 verification passed`
            );
          }
        } catch (error) {
          throwIfSyncCancelled(controller.signal);
          organizationFailurePaths.add(scanPathKey(source));
          const detail = errorDetail(
            error,
            'The evidence could not be organized by document type.'
          );
          scanResult.rejected.push({
            filename: entry.item.filename,
            path: source,
            ref: entry.item.ref,
            reason: `${fromRework ? 'Rework promotion' : 'Document-type organization'} failed: ${detail}`
          });
          organizationAudits.push(
            errorAuditAction(
              `${fromRework ? 'Rework promotion' : 'Document-type organization'} failed for ${source}.`,
              detail
            )
          );
        }
        updateProcessing(
          'Organizing Evidence by Document Type',
          index + 1,
          organizationMoves.length,
          entry.item.filename,
          'files'
        );
      },
      { beforeBatch: () => throwIfSyncCancelled(controller.signal) }
    );
    if (organizationAudits.length)
      warnAuditFailure(await appendAudits(organizationAudits, sourceSystem.id));
  }
  if (promotedRework && !renamedEvidenceNeedsRescan(promotedForVerification, scanResult.evidence)) {
    keepScanAfterRenames(scanResult, promotedForVerification, promotedSourcePaths, scanPathKey);
    trackReworkValidation(scanResult);
  } else if (promotedRework) {
    const earlierRejections = scanResult.rejected,
      organizedEvidence = scanResult.evidence.filter(
        item =>
          !insideOrganizationRework(item.path) &&
          !insideArchiveTree(item.path) &&
          !insidePermanentSaarArchive(item.path)
      );
    scanReport.lastReported = 0;
    updateProcessing(
      'Verifying Promoted Rework Evidence',
      0,
      undefined,
      `${promotedRework} corrected Rework file${promotedRework === 1 ? ' is' : 's are'} being rediscovered at the canonical destination.`,
      'files'
    );
    scanResult = await scan(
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
      legacyImport
    );
    if (!forceFull)
      scanResult.evidence = distinctByPath([...scanResult.evidence, ...organizedEvidence]);
    trackReworkValidation(scanResult);
    if (scanResult.runId) syncRunIds.push(scanResult.runId);
    const known = new Set(scanResult.rejected.map(item => scanPathKey(item.path ?? item.filename)));
    for (const rejection of earlierRejections) {
      const key = scanPathKey(rejection.path ?? rejection.filename);
      if (!promotedSourcePaths.has(key) && !known.has(key)) scanResult.rejected.push(rejection);
    }
  }
  return { scanResult, organizationFailurePaths, promotedRework };
}
