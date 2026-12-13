import { type StorageRoot } from '../application/tracker-workflow-types.ts';
import { type SystemRecord } from '../domain/tracker-models.ts';
import {
  archiveFlattenedSaars,
  insideOrganizationRework,
  insidePermanentSaarArchive
} from './evidence-storage.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { evidenceFilenamePassesStorageGate, identityFromFilename } from '../lib/filename-utils.ts';
import { appendAudits } from './storage-session.ts';
import { requiresSaarFormClassification } from '../application/workflow-utils.ts';
import { scanPathKey, warnAuditFailure } from './system-storage.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import { errorAuditAction } from '../lib/error-utils.ts';

import { type SessionValue } from './session-runtime.ts';
import { type SyncDigests } from '../application/sync-file-digests.ts';
import { type SyncScanResult, type UpdateProcessing } from './sync-phase-types.ts';

/** What the SAAR form check reads from the Sync in progress. */
export type ClassifyFlattenedSaarsInput = {
  controller: AbortController;
  /** The SAAR form fields this Sync's content check already read, so a fillable form is not read again. */
  syncDigests: SessionValue<SyncDigests>;
  h: StorageRoot;
  legacyImport: boolean;
  scanResult: SyncScanResult;
  sourceSystem: SystemRecord;
  systemId: string;
  updateProcessing: UpdateProcessing;
};

/**
 * The Sync's SAAR form check: reads each active SAAR that needs it to tell a fillable form from a flattened one,
 * and archives flattened SAARs. Moved unchanged out of syncMapped.
 */
export async function classifyFlattenedSaars(input: ClassifyFlattenedSaarsInput) {
  const {
    controller,
    h,
    legacyImport,
    scanResult,
    sourceSystem,
    syncDigests,
    systemId,
    updateProcessing
  } = input;
  const activeSaarEvidence = scanResult.evidence.filter(
      item =>
        !item.encryptedPdf &&
        !insidePermanentSaarArchive(item.path) &&
        requiresSaarFormClassification(item.filename) &&
        (legacyImport || !item.unchanged || insideOrganizationRework(item.path)) &&
        (!insideOrganizationRework(item.path) ||
          evidenceFilenamePassesStorageGate(
            item.filename,
            organizationFromFolderPath(item.path, h.name, identityFromFilename(item.filename)),
            systemId
          ))
    ),
    activeSaarCount = activeSaarEvidence.length;
  if (activeSaarCount) {
    updateProcessing(
      'Checking SAAR Form Structure',
      0,
      activeSaarCount,
      'Flattened SAAR copies are permanently archived; readable fillable forms remain active.',
      'SAARs'
    );
    const flattened = await archiveFlattenedSaars(
      h,
      activeSaarEvidence,
      controller.signal,
      (processed, total, filename) =>
        updateProcessing('Checking SAAR Form Structure', processed, total, filename, 'SAARs'),
      item => syncDigests.current.find(item)?.saarFields?.fillable
    );
    throwIfSyncCancelled(controller.signal);
    const blockedPaths = new Set([
      ...flattened.removedPaths,
      ...flattened.errors.map(item => scanPathKey(item.item.path))
    ]);
    if (blockedPaths.size)
      scanResult.evidence = scanResult.evidence.filter(
        item => !blockedPaths.has(scanPathKey(item.path))
      );
    for (const item of flattened.archived)
      scanResult.rejected.push({
        filename: item.source.split('/').pop() ?? item.source,
        path: item.archived,
        reason:
          'Flattened SAAR: the non-fillable copy was compressed when needed and moved to the permanent organization SAAR Archive.'
      });
    for (const item of flattened.errors)
      scanResult.rejected.push({
        filename: item.item.filename,
        path: item.item.path,
        ref: item.item.ref,
        reason: `SAAR form classification failed: ${item.message}`
      });
    const audits = [
      ...flattened.compressed.map(
        item =>
          `FLATTENED SAAR COMPRESSION: ${item.source} converted to verified ZIP ${item.compressed}`
      ),
      ...flattened.archived.map(
        item =>
          `FLATTENED SAAR ARCHIVE: ${item.source} moved to permanent organization SAAR Archive ${item.archived}`
      ),
      ...flattened.errors.map(item =>
        errorAuditAction(
          `Flattened SAAR classification failed for ${item.item.path}.`,
          item.message
        )
      )
    ];
    if (audits.length) warnAuditFailure(await appendAudits(audits, sourceSystem.id));
  }
}
