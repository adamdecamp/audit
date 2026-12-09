import {
  type BrowserFileRef,
  type BrowserScanCacheState,
  type DirectoryWithEntries,
  type EvidenceHandle,
  type PortableFileRef,
  type ScanRejection,
  type ScannedEvidence,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import {
  browserRootControlFilename,
  insideOrganizationIncoming,
  insideOrganizationRework,
  insidePermanentSaarArchive,
  managedEvidenceDirectory,
  permanentSaarArchiveDirectory
} from './evidence-storage.ts';
import {
  type SyncIndexEntry,
  syncIndexEntryMatches,
  syncIndexKey,
  throwIfSyncCancelled,
  unpackPortableScan
} from '../lib/sync-utils.ts';
import {
  acceptsEvidenceExtension,
  evidenceFileLimit,
  inspectEvidenceBytes,
  validateReadableOrStrictEncryptedEvidence
} from '../application/evidence-validation.ts';
import { filenameMatchesKind } from '../lib/filename-utils.ts';
import {
  isPortableRoot,
  portableRequest,
  reportOperationalError,
  trackerWindow
} from './storage-session.ts';
import {
  organizationArtifactDirectory,
  organizationIncomingDirectory,
  portableFile,
  readBrowserSyncIndex,
  writeBrowserSyncIndex
} from './system-storage.ts';
import { createEvidenceRechecker } from '../application/evidence-recheck.ts';
import { insideArchiveTree } from '../application/document-renamer-utils.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import { evidenceValidationCacheVersion } from '../lib/version.ts';
import { withReadRetry } from '../lib/operation-timeout.ts';
import { withoutReworkMarker } from '../lib/rework-marker.ts';
import { type SyncSessionContext } from './sync-session.ts';

/** What the folder scan uses from the page. */
export type SyncScanContext = Pick<
  SyncSessionContext,
  'effectiveSelected' | 'syncDigests' | 'syncSignatureRequirement'
>;

/**
 * The Sync folder scan: walks the mapped folder (or asks the launcher to), validates evidence filenames, and
 * returns what it found. Moved unchanged out of the Sync workflow; the workflow builds it with its context.
 */
export function createSyncScan(context: SyncScanContext) {
  const { effectiveSelected, syncDigests, syncSignatureRequirement } = context;
  async function scan(
    dir: StorageRoot,
    onProgress?: (processed: number, total?: number, filename?: string) => void,
    signal?: AbortSignal,
    found: string[] = [],
    depth = 0,
    handles = new Map<string, EvidenceHandle>(),
    rejected: ScanRejection[] = [],
    counter = { value: 0 },
    evidence: ScannedEvidence[] = [],
    relativeDirectory = '',
    forceFull = false,
    browserCache?: BrowserScanCacheState,
    includeSaarHistory = false,
    organization?: string,
    legacyImport = false,
    portablePayload?: unknown
  ) {
    throwIfSyncCancelled(signal);
    if (depth === 0) syncDigests.current.clear();
    if (!isPortableRoot(dir) && !forceFull)
      throw new Error(
        'Routine Sync requires the portable app local workspace. Select Full Rescan to scan a mapped folder.'
      );
    if (isPortableRoot(dir)) {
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
    const ownsCache = !browserCache;
    if (!browserCache)
      browserCache = {
        previous: await readBrowserSyncIndex(dir as FileSystemDirectoryHandle, forceFull),
        next: [],
        unchanged: 0,
        validated: 0,
        ignored: 0
      };
    if (depth > 25) throw new Error('Folder nesting limit exceeded');
    const historicalSaarDirectory = insidePermanentSaarArchive(relativeDirectory);
    const dailyIncomingOnly = !legacyImport && !forceFull;
    for await (const [name, entry] of (dir as DirectoryWithEntries).entries()) {
      throwIfSyncCancelled(signal);
      if (counter.value >= 100000) throw new Error('File scan limit exceeded');
      if (entry.kind === 'directory') {
        const value = name.trim().toLowerCase(),
          reworkDirectory = value === 'rework' || value.endsWith(' rework'),
          incomingDirectory = organizationIncomingDirectory(name),
          artifactDirectory = organizationArtifactDirectory(name);
        if (
          reworkDirectory ||
          permanentSaarArchiveDirectory(name) ||
          historicalSaarDirectory ||
          (dailyIncomingOnly && artifactDirectory && !incomingDirectory) ||
          (managedEvidenceDirectory(name) &&
            (!permanentSaarArchiveDirectory(name) || !includeSaarHistory))
        )
          continue;
      }
      if (entry.kind === 'file') {
        if (
          historicalSaarDirectory &&
          (!acceptsEvidenceExtension(name) || !filenameMatchesKind(name, 'SAAR'))
        )
          continue;
        if (browserRootControlFilename(name)) continue;
        const cleanName = oneLine(entry.name),
          path = relativeDirectory ? `${relativeDirectory}/${cleanName}` : cleanName;
        if (
          dailyIncomingOnly &&
          !insideOrganizationIncoming(path) &&
          !insideOrganizationRework(path)
        )
          continue;
        counter.value++;
        const supportedEvidence = acceptsEvidenceExtension(cleanName),
          ref: BrowserFileRef = {
            kind: 'browser',
            path,
            name: cleanName,
            parent: dir as FileSystemDirectoryHandle,
            handle: entry as FileSystemFileHandle
          };
        try {
          const file = await ref.handle.getFile(),
            current: SyncIndexEntry = {
              path,
              name: cleanName,
              size: file.size,
              lastModifiedUnixMs: file.lastModified,
              accepted: false,
              error: '',
              encryptedPdf: false
            },
            previous = browserCache.previous.get(syncIndexKey(path)),
            reworkEvidence = insideOrganizationRework(path),
            cached =
              !(legacyImport && reworkEvidence) &&
              !!previous &&
              syncIndexEntryMatches(previous, current);
          if (!supportedEvidence) {
            browserCache.ignored++;
            browserCache.next.push({
              ...current,
              accepted: false,
              error: 'Only PDF evidence or a ZIP containing one PDF is accepted.'
            });
            continue;
          }
          if (cached) {
            browserCache.unchanged++;
            current.accepted = previous.accepted;
            current.error = previous.error;
            current.encryptedPdf = previous.encryptedPdf;
          } else if (historicalSaarDirectory) {
            browserCache.validated++;
            current.accepted = true;
          } else {
            browserCache.validated++;
            let cacheable = true;
            try {
              if (!acceptsEvidenceExtension(cleanName))
                throw new Error('Only PDF evidence or a ZIP containing one PDF is accepted.');
              if (file.size > evidenceFileLimit)
                throw new Error('The file exceeds the 100 MB evidence limit.');
              current.encryptedPdf = await withReadRetry(
                async operationSignal => {
                  const retryFile = await ref.handle.getFile(),
                    inspected = inspectEvidenceBytes(
                      cleanName,
                      new Uint8Array(await retryFile.arrayBuffer())
                    ),
                    encryptedPdf = await validateReadableOrStrictEncryptedEvidence(
                      inspected,
                      withoutReworkMarker(cleanName),
                      path,
                      '',
                      undefined,
                      {
                        signatureRequiredFor: syncSignatureRequirement(
                          effectiveSelected,
                          cleanName,
                          path
                        )
                      }
                    );
                  throwIfSyncCancelled(operationSignal);
                  return encryptedPdf;
                },
                {
                  timeoutMs: 30000,
                  retryTimeoutMs: 60000,
                  signal,
                  message: `${cleanName} could not be validated within 30 seconds.`,
                  retryMessage: `${cleanName} could not be validated after one retry within 60 seconds.`
                }
              );
              throwIfSyncCancelled(signal);
              current.accepted = true;
            } catch (error) {
              throwIfSyncCancelled(signal);
              current.error =
                error instanceof Error
                  ? oneLine(error.message)
                  : 'The evidence file is unreadable.';
              if (
                error instanceof DOMException &&
                ['NotAllowedError', 'NotReadableError', 'SecurityError'].includes(error.name)
              )
                cacheable = false;
            }
            const after = await ref.handle.getFile();
            if (after.size !== current.size || after.lastModified !== current.lastModifiedUnixMs) {
              current.accepted = false;
              current.error = 'The evidence file changed during Sync. Run Sync again.';
              rejected.push({ filename: cleanName, reason: current.error, path, ref });
              continue;
            }
            if (!cacheable) {
              rejected.push({
                filename: cleanName,
                reason: current.error || 'The evidence file could not be read.',
                path,
                ref
              });
              continue;
            }
          }
          browserCache.next.push(current);
          if (!current.accepted) {
            rejected.push({
              filename: cleanName,
              reason: current.error || 'The evidence file is unreadable.',
              path,
              ref,
              unchanged: cached
            });
            continue;
          }
          found.push(cleanName);
          evidence.push({
            id: path,
            path,
            filename: withoutReworkMarker(cleanName),
            ref,
            size: file.size,
            lastModifiedUnixMs: file.lastModified,
            unchanged: cached,
            encryptedPdf: !!current.encryptedPdf
          });
          if (!handles.has(cleanName)) handles.set(cleanName, ref);
        } catch (error) {
          throwIfSyncCancelled(signal);
          if (supportedEvidence)
            rejected.push({
              filename: cleanName,
              reason: error instanceof Error ? error.message : 'The evidence file is unreadable.',
              path,
              ref
            });
          else browserCache.ignored++;
        } finally {
          onProgress?.(counter.value, undefined, cleanName);
        }
      } else
        await scan(
          entry as FileSystemDirectoryHandle,
          onProgress,
          signal,
          found,
          depth + 1,
          handles,
          rejected,
          counter,
          evidence,
          relativeDirectory ? `${relativeDirectory}/${name}` : name,
          forceFull,
          browserCache,
          includeSaarHistory,
          organization,
          legacyImport
        );
    }
    if (ownsCache)
      try {
        await writeBrowserSyncIndex(dir as FileSystemDirectoryHandle, browserCache.next);
      } catch (error) {
        void reportOperationalError(
          'Shared Sync index save failed; validated scan results remain usable.',
          error,
          trackerWindow().__activeSystemId,
          { audit: false }
        );
      }
    if (ownsCache && rejected.length)
      void reportOperationalError(
        `Sync scan recorded ${rejected.length} rejected or unreadable file${rejected.length === 1 ? '' : 's'}.`,
        new Error(rejected.map(item => `${item.path}: ${item.reason}`).join('\n')),
        trackerWindow().__activeSystemId,
        { audit: false }
      );
    return {
      files: found,
      handles,
      rejected,
      scanned: counter.value,
      evidence,
      unchanged: browserCache.unchanged,
      validated: browserCache.validated,
      ignored: browserCache.ignored,
      runId: undefined as string | undefined
    };
  }
  return scan;
}
