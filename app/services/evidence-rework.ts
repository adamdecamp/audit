// Evidence files, moving evidence to Rework and the Rework retention pass, for both launcher and browser folders.
// Split unchanged out of evidence-storage.ts.
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { decodePathMutationResponse } from '../infrastructure/portable-contracts.ts';
import { sha256Bytes } from '../application/backup-utils.ts';
import { validOrganizationFolderName } from '../application/document-renamer-utils.ts';
import { errorDetail } from '../lib/error-utils.ts';
import { acceptsEvidenceExtension } from '../application/evidence-validation.ts';
import {
  disabledSaarFilename,
  filenameMatchesKind,
  operatorMarkedIncomplete,
  parseDate
} from '../lib/filename-utils.ts';
import {
  syncIndexChecksumFilename,
  syncIndexFilename,
  throwIfSyncCancelled
} from '../lib/sync-utils.ts';
import { evidenceValidationCacheVersion } from '../lib/version.ts';
import { archiveRetentionDisposition } from '../application/workflow-utils.ts';
import type {
  BrowserFileRef,
  DirectoryWithEntries,
  ReworkCandidate,
  StorageRoot
} from '../application/tracker-workflow-types.ts';
import { hasReworkMarker } from '../lib/rework-marker.ts';
import {
  moveEvidenceToReworkInBrowser,
  moveUnacceptedFileToRework
} from '../application/browser-rework.ts';
import {
  isPortableRoot,
  leaseFile,
  portableRequest,
  renamerQueueFilename,
  requireActiveLease
} from './storage-session.ts';
import {
  isPortableFile,
  organizationArtifactDirectory,
  organizationIncomingDirectory,
  withStorageMutationTimeout
} from './system-storage.ts';
import { activeRetentionYears, managedEvidenceDirectory } from './evidence-folders.ts';
import { archiveEvidence } from './evidence-archive.ts';

export async function moveEvidenceToRework(
  root: StorageRoot,
  candidate: ReworkCandidate,
  signal?: AbortSignal
) {
  throwIfSyncCancelled(signal);
  await requireActiveLease(root);
  if (isPortableRoot(root)) {
    const response = await portableRequest(
        root,
        `rework?path=${encodeURIComponent(candidate.path)}`,
        { method: 'POST', signal }
      ),
      result = await decodeJsonResponse(
        response,
        'Evidence Rework move',
        decodePathMutationResponse('reworked', 'Evidence Rework move')
      );
    return result.path;
  }
  if (isPortableFile(candidate.ref))
    throw new Error('The selected correction file does not belong to this browser folder.');
  return moveEvidenceToReworkInBrowser(
    root,
    candidate as ReworkCandidate & { ref: BrowserFileRef },
    signal
  );
}
export function browserRootControlFilename(name: string) {
  return [
    name === leaseFile,
    name === 'tracker-active-session.json',
    name === 'information-system-user-tracker.json',
    name === syncIndexFilename,
    name === syncIndexChecksumFilename,
    name === renamerQueueFilename
  ].some(Boolean);
}
export type ReworkRetentionResult = {
  moved: { source: string; archived: string; bucket: string; evidenceDate: string }[];
  compressed: { source: string; compressed: string }[];
  deleted: { source: string; sha256: string; reason: string; auditRecorded?: boolean }[];
  preserved: { source: string; sha256: string; reason: string; auditRecorded?: boolean }[];
  errors: { path: string; message: string }[];
  scanned: number;
  skippedSaar: number;
  current: number;
  undated: number;
  dailyFullSweep?: boolean;
  unchangedSkipped?: number;
};
export async function browserOrganizationScope(
  root: FileSystemDirectoryHandle,
  organization: string
) {
  if (!validOrganizationFolderName(organization))
    throw new Error('The targeted organization name is invalid.');
  const organizations = await root.getDirectoryHandle('Organizations'),
    directory = await organizations.getDirectoryHandle(organization);
  return { directory, path: `Organizations/${organization}` };
}
export async function processReworkRetention(
  root: StorageRoot,
  signal: AbortSignal,
  forceFull = false,
  organization?: string,
  legacyImport = false
): Promise<ReworkRetentionResult> {
  await requireActiveLease(root);
  throwIfSyncCancelled(signal);
  if (isPortableRoot(root)) {
    const query = `rework-retention?rules=${encodeURIComponent(evidenceValidationCacheVersion)}&full=${forceFull ? '1' : '0'}&legacy=${legacyImport ? '1' : '0'}${organization ? `&organization=${encodeURIComponent(organization)}` : ''}`,
      response = await portableRequest(root, query, { method: 'POST', signal });
    // Not yet decoded: five nested lists of launcher paths and messages; a decoder needs checking on Windows first.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- see above
    return response.json() as Promise<ReworkRetentionResult>;
  }
  const fastDaily = !forceFull && !legacyImport,
    scope = organization
      ? await browserOrganizationScope(root, organization)
      : { directory: root, path: '' },
    result: ReworkRetentionResult = {
      moved: [],
      compressed: [],
      deleted: [],
      preserved: [],
      errors: [],
      scanned: 0,
      skippedSaar: 0,
      current: 0,
      undated: 0
    },
    pending: {
      directory: FileSystemDirectoryHandle;
      path: string;
      depth: number;
      insideRework: boolean;
      insideIncoming: boolean;
      insideArchive: boolean;
      insideSaarArchive: boolean;
    }[] = [
      {
        directory: scope.directory,
        path: scope.path,
        depth: 0,
        insideRework: false,
        insideIncoming: false,
        insideArchive: false,
        insideSaarArchive: false
      }
    ];
  for (let current = pending.pop(); current; current = pending.pop()) {
    throwIfSyncCancelled(signal);
    if (current.depth > 25) {
      result.errors.push({
        path: current.path,
        message: 'Folder nesting limit exceeded during the Archive preflight.'
      });
      continue;
    }
    try {
      for await (const [name, entry] of (current.directory as DirectoryWithEntries).entries()) {
        throwIfSyncCancelled(signal);
        const originalPath = current.path ? `${current.path}/${name}` : name;
        if (entry.kind === 'directory') {
          const normalized = name.trim().toLowerCase(),
            isRework = normalized === 'rework' || normalized.endsWith(' rework'),
            isIncoming = organizationIncomingDirectory(name),
            isArtifact = organizationArtifactDirectory(name, current.path.split('/').at(-1) ?? ''),
            isSaarArchive = normalized.endsWith(' saar archive'),
            isArchive = normalized.endsWith(' archive');
          if (current.insideArchive || isArchive) {
            if (!fastDaily)
              pending.push({
                directory: entry as FileSystemDirectoryHandle,
                path: originalPath,
                depth: current.depth + 1,
                insideRework: false,
                insideIncoming: false,
                insideArchive: true,
                insideSaarArchive: current.insideSaarArchive || isSaarArchive
              });
          } else if (isRework) continue;
          else if (current.insideIncoming || isIncoming)
            pending.push({
              directory: entry as FileSystemDirectoryHandle,
              path: originalPath,
              depth: current.depth + 1,
              insideRework: false,
              insideIncoming: true,
              insideArchive: false,
              insideSaarArchive: false
            });
          else if (!managedEvidenceDirectory(name) && !isArtifact)
            pending.push({
              directory: entry as FileSystemDirectoryHandle,
              path: originalPath,
              depth: current.depth + 1,
              insideRework: false,
              insideIncoming: false,
              insideArchive: false,
              insideSaarArchive: false
            });
          continue;
        }
        if (fastDaily && !current.insideRework && !current.insideIncoming) continue;
        if (operatorMarkedIncomplete(name)) {
          result.scanned++;
          try {
            const file = await (entry as FileSystemFileHandle).getFile(),
              bytes = new Uint8Array(await file.arrayBuffer()),
              sha256 = await sha256Bytes(bytes);
            throwIfSyncCancelled(signal);
            result.preserved.push({
              source: originalPath,
              sha256,
              reason: 'Operator-marked Incomplete evidence preserved for manual review'
            });
          } catch (error) {
            throwIfSyncCancelled(signal);
            result.errors.push({
              path: originalPath,
              message: errorDetail(
                error,
                'The operator-marked Incomplete file could not be recorded for manual review.'
              )
            });
          }
          continue;
        }
        if (!acceptsEvidenceExtension(name)) {
          if (
            current.insideArchive ||
            current.insideRework ||
            hasReworkMarker(name) ||
            (current.depth === 0 && browserRootControlFilename(name))
          )
            continue;
          result.scanned++;
          const ref: BrowserFileRef = {
            kind: 'browser',
            path: originalPath,
            name,
            parent: current.directory,
            handle: entry as FileSystemFileHandle
          };
          try {
            const reworked = await withStorageMutationTimeout(
              `Marking unaccepted file ${name} REWORK`,
              () => moveUnacceptedFileToRework(root, originalPath, ref),
              signal
            );
            result.moved.push({
              source: originalPath,
              archived: reworked,
              bucket: 'Unaccepted File Format',
              evidenceDate: 'Not Applicable'
            });
          } catch (error) {
            throwIfSyncCancelled(signal);
            result.errors.push({
              path: originalPath,
              message: errorDetail(error, 'The unaccepted file could not be marked REWORK.')
            });
          }
          continue;
        }
        result.scanned++;
        const path = originalPath,
          filename = name,
          ref: BrowserFileRef = {
            kind: 'browser',
            path,
            name,
            parent: current.directory,
            handle: entry as FileSystemFileHandle
          };
        const saar = filenameMatchesKind(filename, 'SAAR'),
          disabledSaar = disabledSaarFilename(filename),
          archivedSaar = current.insideArchive && !current.insideSaarArchive && saar,
          insideSuperseded =
            current.insideArchive &&
            current.path.split('/').some(segment => segment.toLowerCase() === 'superseded'),
          datedArchiveRepair =
            insideSuperseded &&
            !saar &&
            !!parseDate(filename) &&
            archiveRetentionDisposition(filename, new Date(), activeRetentionYears()) === 'Archive';
        if (current.insideSaarArchive) continue;
        if (current.insideArchive && !archivedSaar && !datedArchiveRepair) continue;
        if (!current.insideArchive && saar && !disabledSaar) {
          result.skippedSaar++;
          continue;
        }
        if (!archivedSaar && !disabledSaar && !datedArchiveRepair) {
          if (parseDate(filename)) result.current++;
          else result.undated++;
          continue;
        }
        try {
          const archived = await withStorageMutationTimeout(
              `Archiving ${filename}`,
              operationSignal =>
                archiveEvidence(
                  root,
                  {
                    id: `retention-preflight:${path}`,
                    userId: '',
                    kind: saar ? 'SAAR' : '',
                    filename,
                    path,
                    currentFilename: '',
                    ref
                  },
                  operationSignal
                ),
              signal
            ),
            evidenceDate = parseDate(filename),
            bucket = archivedSaar || disabledSaar ? 'Permanent SAAR' : 'Recovered From Superseded';
          result.moved.push({
            source: path,
            archived,
            bucket,
            evidenceDate:
              evidenceDate?.toISOString().slice(0, 10) ??
              (saar ? 'Permanent SAAR' : 'Recognized Filename Year')
          });
        } catch (error) {
          throwIfSyncCancelled(signal);
          result.errors.push({
            path,
            message: errorDetail(error, 'The Archive preflight could not move this evidence.')
          });
        }
      }
    } catch (error) {
      throwIfSyncCancelled(signal);
      result.errors.push({
        path: current.path,
        message: errorDetail(error, 'The Archive preflight could not inspect this folder.')
      });
    }
  }
  return result;
}
