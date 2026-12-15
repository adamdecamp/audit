// Evidence files, storing compliance reports and refreshing recorded evidence locations, for both launcher and browser folders.
// Split unchanged out of evidence-storage.ts.
import { sha256Bytes } from '../application/backup-utils.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { errorDetail, oneLineText as oneLine } from '../lib/error-utils.ts';
import { acceptsEvidenceExtension } from '../application/evidence-validation.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import {
  decodeEvidenceLocationsResponse,
  decodeStoredReportResponse
} from '../infrastructure/portable-contracts.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import type {
  BrowserFileRef,
  DirectoryWithEntries,
  PortableFileRef,
  ScanRejection,
  ScannedEvidence,
  StorageRoot
} from '../application/tracker-workflow-types.ts';
import {
  browserSupportDirectory,
  isPortableRoot,
  portableRequest,
  requireActiveLease
} from './storage-session.ts';
import { writeTextFile } from './system-storage.ts';
import { managedEvidenceDirectory } from './evidence-folders.ts';
import { browserRootControlFilename, browserOrganizationScope } from './evidence-rework.ts';

export async function storeComplianceReport(
  root: StorageRoot,
  filename: string,
  source: Uint8Array
) {
  await requireActiveLease(root);
  const bytes = new Uint8Array(source.byteLength);
  bytes.set(source);
  if (isPortableRoot(root)) {
    const response = await portableRequest(
      root,
      `report?filename=${encodeURIComponent(filename)}`,
      { method: 'POST', body: new Blob([bytes]) }
    );
    return decodeJsonResponse(response, 'Report storage', decodeStoredReportResponse);
  }
  const directory = await browserSupportDirectory(root, 'Reports'),
    file = await directory.getFileHandle(filename, { create: true }),
    writer = await file.createWritable();
  await writer.write(bytes);
  await writer.close();
  const sha256 = await sha256Bytes(bytes);
  await writeTextFile(directory, `${filename}.sha256`, `${sha256}  ${filename}\n`);
  return { filename, saved: new Date().toISOString(), sha256 };
}
export async function refreshEvidenceLocations(
  root: StorageRoot,
  onProgress?: (processed: number, total?: number, filename?: string) => void,
  signal?: AbortSignal,
  organization?: string,
  fullRescan = false
) {
  throwIfSyncCancelled(signal);
  const evidence: ScannedEvidence[] = [],
    rejected: ScanRejection[] = [];
  if (isPortableRoot(root)) {
    const response = await portableRequest(
        root,
        `locations?full=${fullRescan ? '1' : '0'}${organization ? `&organization=${encodeURIComponent(organization)}` : ''}`,
        { signal }
      ),
      payload = await decodeJsonResponse(
        response,
        'Evidence location listing',
        decodeEvidenceLocationsResponse
      ),
      items = payload.items;
    onProgress?.(0, items.length);
    for (const [index, item] of items.entries()) {
      throwIfSyncCancelled(signal);
      const filename = oneLine(item.name),
        path = String(item.path)
          .replace(/[\r\n\u0000]/g, '')
          .trim(),
        ref: PortableFileRef = { kind: 'portable', systemId: root.systemId, path, name: filename };
      if (!path || path.length > 32767)
        rejected.push({ filename, reason: 'The evidence path is invalid or too long.' });
      else if (item.error) rejected.push({ filename, path, ref, reason: oneLine(item.error) });
      else
        evidence.push({
          id: path,
          path,
          filename,
          ref,
          size: item.size,
          lastModifiedUnixMs: item.lastModifiedUnixMs
        });
      onProgress?.(index + 1, items.length, filename);
    }
    return {
      evidence,
      rejected,
      scanned: items.length,
      skippedZips: payload.skippedZips ?? items.filter(item => /\.zip$/i.test(item.name)).length,
      skippedArchives: payload.skippedArchives ?? 0
    };
  }
  if (!fullRescan)
    throw new Error(
      'Folder discovery requires an explicit Full Rescan. Use the portable app local JSON database for routine status.'
    );
  const scope = organization
      ? await browserOrganizationScope(root, organization)
      : { directory: root, path: '' },
    pending: { directory: FileSystemDirectoryHandle; path: string; depth: number }[] = [
      { directory: scope.directory, path: scope.path, depth: 0 }
    ];
  let scanned = 0,
    skippedArchives = 0;
  for (let current = pending.pop(); current; current = pending.pop()) {
    throwIfSyncCancelled(signal);
    if (current.depth > 25)
      throw new Error('Folder nesting limit exceeded while refreshing evidence locations.');
    const files: { path: string; filename: string; ref: BrowserFileRef }[] = [];
    for await (const [name, entry] of (current.directory as DirectoryWithEntries).entries()) {
      throwIfSyncCancelled(signal);
      const path = current.path ? `${current.path}/${name}` : name;
      if (entry.kind === 'directory') {
        const value = name.trim().toLowerCase(),
          rework = value === 'rework' || value.endsWith(' rework');
        if (managedEvidenceDirectory(name) && !rework) {
          if (value.endsWith(' archive')) skippedArchives++;
          continue;
        }
        pending.push({
          directory: entry as FileSystemDirectoryHandle,
          path,
          depth: current.depth + 1
        });
        continue;
      }
      if (
        (current.depth === 0 && browserRootControlFilename(name)) ||
        !acceptsEvidenceExtension(name)
      )
        continue;
      if (scanned >= 100000) throw new Error('Evidence location limit exceeded.');
      scanned++;
      const filename = oneLine(name);
      files.push({
        path,
        filename,
        ref: {
          kind: 'browser',
          path,
          name: filename,
          parent: current.directory,
          handle: entry as FileSystemFileHandle
        }
      });
    }
    // A mapped share answers each metadata read slowly, so a folder's files are read several at a time. Results are
    // added in the folder's own order, so the evidence list is the same as reading them one by one.
    const before = scanned - files.length,
      metadata = await mapWithConcurrency(
        files,
        8,
        async ({
          ref
        }): Promise<{ size: number; lastModifiedUnixMs: number } | { error: string }> => {
          try {
            const file = await ref.handle.getFile();
            return { size: file.size, lastModifiedUnixMs: file.lastModified };
          } catch (error) {
            return { error: errorDetail(error, 'File metadata could not be read.') };
          }
        },
        {
          signal,
          onCompleted: (completed, _total, index) =>
            onProgress?.(before + completed, undefined, files[index]?.filename)
        }
      );
    for (const [index, { path, filename, ref }] of files.entries()) {
      // mapWithConcurrency returns one result per file, in order.
      const read = metadata[index];
      if (!read) continue;
      if ('error' in read) rejected.push({ filename, path, ref, reason: read.error });
      else
        evidence.push({
          id: path,
          path,
          filename,
          ref,
          size: read.size,
          lastModifiedUnixMs: read.lastModifiedUnixMs
        });
    }
  }
  return {
    evidence,
    rejected,
    scanned,
    skippedZips: evidence.filter(item => /\.zip$/i.test(item.filename)).length,
    skippedArchives
  };
}
/**
 * Lists the evidence for a check the operator started (Reconciliation, or archiving a deleted user's files). The
 * portable app reads its local workspace and the recorded locations without walking the shared folder. A
 * browser-mapped folder has no local database to read, so its folder is walked: these runs are started by the
 * operator and read file metadata only, unlike routine status, which still needs an explicit Full Rescan.
 */
export function locateEvidenceForCheck(
  root: StorageRoot,
  onProgress?: (processed: number, total?: number, filename?: string) => void
) {
  return refreshEvidenceLocations(root, onProgress, undefined, undefined, !isPortableRoot(root));
}
