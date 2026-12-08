import type { SaarReadResult } from '../application/saar-reader.ts';
import {
  applyEvidenceRename,
  insideOrganizationRework,
  insidePermanentSaarArchive,
  normalizeEvidenceDate,
  saarAccountDate
} from './evidence-storage.ts';
import {
  saarReadConcurrency,
  scanPathKey,
  warnAuditFailure,
  withStorageMutationTimeout
} from './system-storage.ts';
import {
  canonicalValidatedSaarFilename,
  canRecoverNewUserSaarFromForm,
  evidenceFilenamePassesStorageGate,
  filenameMatchesKind,
  identityFromFilename,
  parseDate,
  validateNewUserSaarFilename
} from '../lib/filename-utils.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { errorAuditAction, errorDetail } from '../lib/error-utils.ts';
import { appendAudits } from './storage-session.ts';
import {
  keepScanAfterRenames,
  renamedEvidenceNeedsRescan
} from '../application/renamed-evidence.ts';
import type {
  EvidenceHandle,
  ScannedEvidence,
  ScanRejection,
  StorageRoot
} from '../application/tracker-workflow-types.ts';
import { requiresSaarFormClassification } from '../application/workflow-utils.ts';
import type { SyncScan, SyncScanResult, SyncSessionContext } from './sync-session.ts';
import type { SyncCollisionInput } from './sync-collisions.ts';
import type { SystemRecord } from '../domain/tracker-models.ts';

/** What prepareSyncSaars uses from syncMapped. */
export type PrepareSyncSaarsInput = {
  controller: AbortController;
  forceFull: boolean;
  h: StorageRoot;
  legacyImport: boolean;
  normalizationAudits: string[];
  normalizationCollisionPaths: Set<string>;
  normalizationFailures: ScanRejection[];
  normalizedSourcePaths: Set<string>;
  organization: string | undefined;
  queueCollision: SyncCollisionInput['queueCollision'];
  readSaarOnce: SyncSessionContext['readSaarOnce'];
  renamedDuringSync: number;
  renamedForVerification: ScannedEvidence[];
  resetScanProgress: () => void;
  scan: SyncScan;
  scanProgress: (processed: number, total?: number, filename?: string) => void;
  scanRelative: string;
  scanResult: SyncScanResult;
  scanRoot: StorageRoot;
  sourceSystem: SystemRecord;
  syncRunIds: string[];
  systemId: string;
  trackReworkValidation: (result: Pick<SyncScanResult, 'evidence' | 'rejected'>) => void;
  updateProcessing: SyncSessionContext['updateProcessing'];
};

/**
 * Sync's SAAR preparation: reads the SAAR forms that need checking, gives SAARs their canonical filenames, rescans
 * after any renames when it is not safe to keep the first scan, and adds the rename failures to the rejected files.
 * Returns the SAAR reads, the SAARs that go on to organization filing, and the scan result after any rescan. Moved
 * unchanged from syncMapped.
 */
export async function prepareSyncSaars(input: PrepareSyncSaarsInput) {
  const {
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
    renamedForVerification,
    resetScanProgress,
    scan,
    scanProgress,
    scanRelative,
    scanRoot,
    sourceSystem,
    syncRunIds,
    systemId,
    trackReworkValidation,
    updateProcessing
  } = input;
  let { renamedDuringSync, scanResult } = input;
  const saarReads = new Map<string, SaarReadResult>(),
    saarPreparations = legacyImport
      ? scanResult.evidence
          .filter(
            item =>
              !insidePermanentSaarArchive(item.path) &&
              !normalizationCollisionPaths.has(scanPathKey(item.path)) &&
              filenameMatchesKind(item.filename, 'SAAR') &&
              !validateNewUserSaarFilename(item.filename).valid
          )
          .map(item => {
            const identity = identityFromFilename(item.filename),
              folderOrganization = organizationFromFolderPath(item.path, h.name, identity),
              validation = validateNewUserSaarFilename(item.filename, {
                organization: folderOrganization
              });
            return { item, folderOrganization, validation };
          })
      : [],
    formSaarPreparations = saarPreparations.filter(
      entry =>
        !entry.validation.valid &&
        canRecoverNewUserSaarFromForm(entry.item.filename, {
          organization: entry.folderOrganization
        })
    );
  if (formSaarPreparations.length) {
    updateProcessing(
      'Reading New-User SAAR Identity And Date Fields',
      0,
      formSaarPreparations.length,
      `Reading fillable fields from up to ${saarReadConcurrency} SAARs at a time. Official Email text recovery is deferred until a new-user record is selected.`,
      'SAARs'
    );
    const reads = await mapWithConcurrency(
      formSaarPreparations,
      saarReadConcurrency,
      async entry => ({
        entry,
        read: await readSaarOnce(entry.item, controller.signal, false)
      }),
      {
        signal: controller.signal,
        onCompleted: (completed, total, index) =>
          updateProcessing(
            'Reading New-User SAAR Identity And Date Fields',
            completed,
            total,
            `Completed ${completed} of ${total}: ${formSaarPreparations[index].item.filename}`,
            'SAARs'
          )
      }
    );
    for (const { entry, read } of reads) saarReads.set(entry.item.id, read);
  }
  for (const entry of saarPreparations) {
    throwIfSyncCancelled(controller.signal);
    const item = entry.item,
      previousPath = item.path,
      read = saarReads.get(item.id),
      accountActionDate = read && saarAccountDate(read),
      disabled = read?.disabledBySigned === true,
      validation = entry.validation.valid
        ? entry.validation
        : validateNewUserSaarFilename(item.filename, {
            identity: read?.identity,
            organization: entry.folderOrganization || read?.organization,
            accountActionDate,
            allowDisabled: disabled
          });
    if (!validation.valid) continue;
    const dateSource = parseDate(item.filename) ? 'filename' : 'signed Part IV account-action date',
      authoritative = {
        ...validation,
        organization: entry.folderOrganization || validation.organization
      },
      target = canonicalValidatedSaarFilename(
        item.filename,
        authoritative,
        accountActionDate,
        disabled
      );
    if (!target || target.toUpperCase() === item.filename.toUpperCase()) continue;
    try {
      const result = await withStorageMutationTimeout(
        `Normalizing new-user SAAR ${item.filename}`,
        () => normalizeEvidenceDate(h, item, target),
        controller.signal
      );
      if (result.collisionPath)
        queueCollision('Filename Normalization', item, result.collisionPath, target);
      else {
        normalizedSourcePaths.add(scanPathKey(previousPath));
        renamedDuringSync++;
        renamedForVerification.push(item);
        normalizationAudits.push(
          `NORMALIZE NEW-USER SAAR: ${previousPath} renamed to ${result.path}; identity ${authoritative.identity.last}, ${authoritative.identity.first}; organization ${authoritative.organization}; role ${authoritative.role}; account status ${disabled ? 'Disabled' : 'Active'}; date ${dateSource}`
        );
        applyEvidenceRename(item, result);
      }
    } catch (error) {
      throwIfSyncCancelled(controller.signal);
      const detail = errorDetail(error, 'The SAAR filename could not be normalized.');
      normalizationFailures.push({
        filename: item.filename,
        path: previousPath,
        ref: item.ref,
        reason: `SAAR normalization failed: ${detail}`
      });
      normalizationAudits.push(
        errorAuditAction(`New-user SAAR normalization failed for ${previousPath}.`, detail)
      );
      console.warn(`New-user SAAR normalization failed for ${previousPath}`, error);
    }
  }
  if (normalizationAudits.length)
    warnAuditFailure(await appendAudits(normalizationAudits, sourceSystem.id));
  if (
    renamedDuringSync &&
    !renamedEvidenceNeedsRescan(renamedForVerification, scanResult.evidence)
  ) {
    keepScanAfterRenames(scanResult, renamedForVerification, normalizedSourcePaths, scanPathKey);
    trackReworkValidation(scanResult);
  } else if (renamedDuringSync) {
    const earlierRejections = scanResult.rejected;
    resetScanProgress();
    updateProcessing(
      'Verifying Normalized Evidence',
      0,
      undefined,
      `${renamedDuringSync} renamed file${renamedDuringSync === 1 ? '' : 's'} will be checked in one incremental pass.`,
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
    trackReworkValidation(scanResult);
    if (scanResult.runId) syncRunIds.push(scanResult.runId);
    const known = new Set(scanResult.rejected.map(item => scanPathKey(item.path ?? item.filename)));
    for (const rejection of earlierRejections) {
      const key = scanPathKey(rejection.path ?? rejection.filename);
      if (!normalizedSourcePaths.has(key) && !known.has(key)) scanResult.rejected.push(rejection);
    }
  }
  if (normalizationFailures.length) {
    const known = new Set(scanResult.rejected.map(item => scanPathKey(item.path ?? item.filename)));
    for (const failure of normalizationFailures)
      if (!known.has(scanPathKey(failure.path ?? failure.filename)))
        scanResult.rejected.push(failure);
  }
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
  return { activeSaarCount, activeSaarEvidence, saarReads, renamedDuringSync, scanResult };
}
