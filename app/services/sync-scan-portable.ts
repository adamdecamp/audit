import { evidenceValidationCacheVersion } from '../lib/version.ts';
import { portableRequest } from './storage-session.ts';
import { throwIfSyncCancelled, unpackPortableScan } from '../lib/sync-utils.ts';
import { createEvidenceRechecker } from '../application/evidence-recheck.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import type {
  EvidenceHandle,
  PortableFileRef,
  PortableRoot,
  ScannedEvidence,
  ScanRejection
} from '../application/tracker-workflow-types.ts';
import { insideArchiveTree } from '../application/document-renamer-utils.ts';
import { insidePermanentSaarArchive } from './evidence-storage.ts';
import { acceptsEvidenceExtension } from '../application/evidence-validation.ts';
import { portableFile } from './system-storage.ts';
import { filenameMatchesKind } from '../lib/filename-utils.ts';
import { withoutReworkMarker } from '../lib/rework-marker.ts';
import type { SyncScanResult, SyncSessionContext } from './sync-session.ts';

/** What scanPortableRoot uses from scan. */
export type ScanPortableRootInput = {
  counter: { value: number };
  dir: PortableRoot;
  evidence: ScannedEvidence[];
  forceFull: boolean;
  found: string[];
  handles: Map<string, EvidenceHandle>;
  legacyImport: boolean;
  onProgress: ((processed: number, total?: number, filename?: string) => void) | undefined;
  organization: string | undefined;
  portablePayload: unknown;
  rejected: ScanRejection[];
  signal: AbortSignal | undefined;
  syncDigests: SyncSessionContext['syncDigests'];
  syncSignatureRequirement: SyncSessionContext['syncSignatureRequirement'];
};

/**
 * Sync's scan of a portable root: asks the portable app for its evidence list, checks each new or changed file, and
 * returns the scan result. Moved unchanged from scan.
 */
export async function scanPortableRoot(input: ScanPortableRootInput): Promise<SyncScanResult> {
  const {
    counter,
    dir,
    evidence,
    forceFull,
    found,
    handles,
    legacyImport,
    onProgress,
    organization,
    portablePayload,
    rejected,
    signal,
    syncDigests,
    syncSignatureRequirement
  } = input;
  const query = `scan?rules=${encodeURIComponent(evidenceValidationCacheVersion)}&full=${forceFull ? '1' : '0'}&legacy=${legacyImport ? '1' : '0'}${organization ? `&organization=${encodeURIComponent(organization)}` : ''}`,
    raw = portablePayload ?? (await (await portableRequest(dir, query, { signal })).json()),
    payload = unpackPortableScan<{
      name: string;
      path: string;
      size?: number;
      lastModifiedUnixMs?: number;
      accepted?: boolean;
      error?: string;
      unchanged?: boolean;
      encryptedPdf?: boolean;
      externalSharedAddition?: boolean;
    }>(raw),
    items = payload.items,
    runId = payload.runId;
  throwIfSyncCancelled(signal);
  let unchanged = 0,
    validated = 0,
    ignored = 0;
  onProgress?.(0, items.length);
  // Start the browser content checks in Sync order; the rechecker reads several files at once and the loop below still records results in order.
  const recheck = createEvidenceRechecker(dir.name, signal),
    entries = items.map(item => {
      const cleanName = oneLine(item.name),
        cleanPath = String(item.path)
          .replace(/[\r\n\u0000]/g, '')
          .trim(),
        ref: PortableFileRef = {
          kind: 'portable',
          systemId: dir.systemId,
          path: cleanPath,
          name: cleanName
        },
        check =
          !insideArchiveTree(cleanPath) &&
          !insidePermanentSaarArchive(cleanPath) &&
          acceptsEvidenceExtension(cleanName) &&
          !!cleanPath &&
          cleanPath.length <= 32767 &&
          item.accepted !== false &&
          !(item.unchanged && !item.encryptedPdf)
            ? recheck(
                operationSignal => portableFile(ref, operationSignal),
                cleanName,
                cleanPath,
                syncSignatureRequirement(dir.systemId, cleanName, cleanPath),
                filenameMatchesKind(withoutReworkMarker(cleanName), 'SAAR')
              )
            : undefined;
      check?.catch(() => undefined);
      return { item, cleanName, cleanPath, ref, check };
    });
  for (const { item, cleanName, cleanPath, ref, check } of entries) {
    throwIfSyncCancelled(signal);
    const supportedEvidence = acceptsEvidenceExtension(cleanName),
      historicalSaar =
        insidePermanentSaarArchive(cleanPath) && filenameMatchesKind(cleanName, 'SAAR');
    counter.value++;
    try {
      if (insideArchiveTree(cleanPath) || insidePermanentSaarArchive(cleanPath)) continue;
      if (!supportedEvidence) {
        ignored++;
        continue;
      }
      if (item.unchanged && !item.encryptedPdf) unchanged++;
      else validated++;
      if (!cleanPath || cleanPath.length > 32767) {
        rejected.push({
          filename: cleanName,
          reason: 'The evidence path is invalid or too long.'
        });
        continue;
      }
      if (item.accepted === false || !acceptsEvidenceExtension(cleanName)) {
        rejected.push({
          filename: cleanName,
          reason: oneLine(
            item.error ?? 'Only PDF evidence or a ZIP containing one PDF is accepted.'
          ),
          path: cleanPath,
          ref,
          unchanged: !!item.unchanged
        });
        continue;
      }
      if ((item.unchanged && !item.encryptedPdf) || historicalSaar) {
        found.push(cleanName);
        evidence.push({
          id: cleanPath,
          path: cleanPath,
          filename: withoutReworkMarker(cleanName),
          ref,
          size: item.size,
          lastModifiedUnixMs: item.lastModifiedUnixMs,
          unchanged: !!item.unchanged,
          encryptedPdf: !!item.encryptedPdf,
          externalSharedAddition: !!item.externalSharedAddition
        });
        if (!handles.has(cleanName)) handles.set(cleanName, ref);
        continue;
      }
      try {
        if (!check) throw new Error('The evidence file was not checked.');
        const result = await check;
        throwIfSyncCancelled(signal);
        syncDigests.current.record(cleanPath, {
          size: item.size ?? result.file.size,
          lastModifiedUnixMs: item.lastModifiedUnixMs ?? result.file.lastModified,
          containerSha256: result.containerSha256,
          pdfSha256: result.pdfSha256,
          encryptedPdf: result.encryptedPdf,
          pdfName: result.pdfName,
          saarFields: result.saarFields
        });
        found.push(cleanName);
        evidence.push({
          id: cleanPath,
          path: cleanPath,
          filename: withoutReworkMarker(cleanName),
          ref,
          size: item.size ?? result.file.size,
          lastModifiedUnixMs: item.lastModifiedUnixMs ?? result.file.lastModified,
          unchanged: false,
          encryptedPdf: result.encryptedPdf,
          externalSharedAddition: !!item.externalSharedAddition
        });
        if (!handles.has(cleanName)) handles.set(cleanName, ref);
      } catch (error) {
        throwIfSyncCancelled(signal);
        rejected.push({
          filename: cleanName,
          reason: error instanceof Error ? error.message : 'The evidence file is unreadable.',
          path: cleanPath,
          ref
        });
      }
    } finally {
      onProgress?.(counter.value, items.length, cleanName);
    }
  }
  return {
    files: found,
    handles,
    rejected,
    scanned: counter.value,
    evidence,
    unchanged,
    validated,
    ignored,
    runId
  };
}
