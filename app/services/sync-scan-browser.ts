import type {
  BrowserFileRef,
  BrowserScanCacheState,
  DirectoryWithEntries,
  EvidenceHandle,
  ScannedEvidence,
  ScanRejection,
  StorageRoot
} from '../application/tracker-workflow-types.ts';
import {
  type SyncIndexEntry,
  syncIndexEntryMatches,
  syncIndexKey,
  throwIfSyncCancelled
} from '../lib/sync-utils.ts';
import { organizationArtifactDirectory, organizationIncomingDirectory } from './system-storage.ts';
import {
  browserRootControlFilename,
  insideOrganizationIncoming,
  insideOrganizationRework,
  managedEvidenceDirectory,
  permanentSaarArchiveDirectory
} from './evidence-storage.ts';
import {
  acceptsEvidenceExtension,
  evidenceFileLimit,
  inspectEvidenceBytes,
  validateReadableOrStrictEncryptedEvidence
} from '../application/evidence-validation.ts';
import { filenameMatchesKind } from '../lib/filename-utils.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import { withReadRetry } from '../lib/operation-timeout.ts';
import { withoutReworkMarker } from '../lib/rework-marker.ts';
import type { SyncScanResult, SyncSessionContext } from './sync-session.ts';

/** scan, which the walk calls for each subfolder. */
export type SyncScan = (
  dir: StorageRoot,
  onProgress?: (processed: number, total?: number, filename?: string) => void,
  signal?: AbortSignal,
  found?: string[],
  depth?: number,
  handles?: Map<string, EvidenceHandle>,
  rejected?: ScanRejection[],
  counter?: { value: number },
  evidence?: ScannedEvidence[],
  relativeDirectory?: string,
  forceFull?: boolean,
  browserCache?: BrowserScanCacheState,
  includeSaarHistory?: boolean,
  organization?: string,
  legacyImport?: boolean,
  portablePayload?: unknown
) => Promise<SyncScanResult>;

/** What walkSyncFolder uses from scan. */
export type WalkSyncFolderInput = {
  browserCache: BrowserScanCacheState;
  counter: { value: number };
  dailyIncomingOnly: boolean;
  depth: number;
  dir: StorageRoot;
  effectiveSelected: SyncSessionContext['effectiveSelected'];
  evidence: ScannedEvidence[];
  forceFull: boolean;
  found: string[];
  handles: Map<string, EvidenceHandle>;
  historicalSaarDirectory: boolean;
  includeSaarHistory: boolean;
  legacyImport: boolean;
  onProgress: ((processed: number, total?: number, filename?: string) => void) | undefined;
  organization: string | undefined;
  rejected: ScanRejection[];
  relativeDirectory: string;
  scan: SyncScan;
  signal: AbortSignal | undefined;
  syncSignatureRequirement: SyncSessionContext['syncSignatureRequirement'];
};

/**
 * Sync's walk of a mapped browser folder: checks each evidence file in the folder and scans each subfolder it should
 * enter, adding to the lists scan passed in. Moved unchanged from scan.
 */
export async function walkSyncFolder(input: WalkSyncFolderInput) {
  const {
    browserCache,
    counter,
    dailyIncomingOnly,
    depth,
    dir,
    effectiveSelected,
    evidence,
    forceFull,
    found,
    handles,
    historicalSaarDirectory,
    includeSaarHistory,
    legacyImport,
    onProgress,
    organization,
    rejected,
    relativeDirectory,
    scan,
    signal,
    syncSignatureRequirement
  } = input;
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
      if (dailyIncomingOnly && !insideOrganizationIncoming(path) && !insideOrganizationRework(path))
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
              error instanceof Error ? oneLine(error.message) : 'The evidence file is unreadable.';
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
}
