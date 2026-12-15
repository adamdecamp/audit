// Evidence files, archiving evidence, restoring archived and disabled-user evidence, for both launcher and browser folders.
// Split unchanged out of evidence-storage.ts.
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { decodePathMutationResponse } from '../infrastructure/portable-contracts.ts';
import { sha256Bytes } from '../application/backup-utils.ts';
import { distinctByPath } from '../lib/cleanup-utils.ts';
import {
  insideArchiveTree,
  organizationFromFolderPath
} from '../application/document-renamer-utils.ts';
import { errorDetail, isMissingEvidenceError } from '../lib/error-utils.ts';
import { acceptsEvidenceExtension } from '../application/evidence-validation.ts';
import {
  allEvidenceKinds,
  canonicalArtifactKind,
  canonicalManualEvidenceFilename,
  disabledSaarFilename,
  filenameMatchesKind,
  identityFromFilename,
  organizationArtifactStorageFolder,
  parseDate,
  preserveEvidenceExtension,
  saarLabelFromFilename
} from '../lib/filename-utils.ts';
import { validManifestArtifactPath } from '../lib/manifest-validation.ts';
import { SessionLeaseLostError, portableArchiveAction } from '../lib/portable-request-utils.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import {
  activeUserProtectsEvidenceFromDeletion,
  archiveRetentionDisposition,
  evidenceBelongsToUserArchiveScope,
  hasActiveDuplicateEvidenceScope,
  type DeletionEvidenceUser
} from '../application/workflow-utils.ts';
import type { Artifact, UserRecord } from '../domain/tracker-models.ts';
import type {
  ActiveEvidenceRecovery,
  ArchiveCandidate,
  BrowserFileRef,
  DeleteEvidenceScanResult,
  DirectoryWithEntries,
  PortableFileRef,
  ScannedEvidence,
  StorageRoot
} from '../application/tracker-workflow-types.ts';
import { browserCleanupDirectory, browserFileExists } from '../application/browser-rework.ts';
import { verifyArchivedEvidenceExists } from '../infrastructure/evidence-existence.ts';
import {
  currentActor,
  isPortableRoot,
  portableRequest,
  requireActiveLease
} from './storage-session.ts';
import {
  isPortableFile,
  safeFilePart,
  scanPathKey,
  withStorageMutationTimeout
} from './system-storage.ts';
import { evidenceFile, hashEvidenceContainer } from './evidence-reading.ts';
import { relocateUserEvidenceFile } from './evidence-upload.ts';
import { activeRetentionYears, browserPermanentSaarArchiveDirectory } from './evidence-folders.ts';
import { browserOrganizationScope } from './evidence-rework.ts';

export async function archiveEvidence(
  root: StorageRoot,
  candidate: ArchiveCandidate,
  signal?: AbortSignal,
  allowReworkSource = false
) {
  throwIfSyncCancelled(signal);
  await requireActiveLease(root);
  if (isPortableRoot(root)) {
    const response = await portableRequest(
        root,
        portableArchiveAction(candidate.path, candidate.archiveFilename, allowReworkSource),
        { method: 'POST', signal }
      ),
      result = await decodeJsonResponse(
        response,
        'Evidence archive',
        decodePathMutationResponse('archived', 'Evidence archive')
      );
    return result.path;
  }
  if (isPortableFile(candidate.ref))
    throw new Error('The selected archive file does not belong to this browser folder.');
  const permanentSaar = filenameMatchesKind(candidate.filename, 'SAAR'),
    bucket =
      archiveRetentionDisposition(candidate.filename, new Date(), activeRetentionYears()) ===
      'Superseded'
        ? 'Superseded'
        : new Date().toISOString().slice(0, 10);
  let destinationDirectory: FileSystemDirectoryHandle, archivePath: string;
  if (permanentSaar) {
    const archive = await browserPermanentSaarArchiveDirectory(root, candidate.path);
    destinationDirectory = archive.directory;
    archivePath = archive.path;
  } else {
    const archive = await browserCleanupDirectory(root, candidate.path, 'Archive');
    destinationDirectory = await archive.directory.getDirectoryHandle(bucket, { create: true });
    archivePath = `${archive.location.path}/${bucket}`;
  }
  const requestedName = candidate.archiveFilename ?? candidate.filename,
    safeName = safeFilePart(requestedName, 180),
    sourceExtension = candidate.filename.toLowerCase().endsWith('.pdf.zip')
      ? '.pdf.zip'
      : candidate.filename.slice(candidate.filename.lastIndexOf('.')).toLowerCase();
  if (!safeName.toLowerCase().endsWith(sourceExtension))
    throw new Error('The archive filename must preserve the evidence extension.');
  const dot = safeName.toLowerCase().endsWith('.pdf.zip')
      ? safeName.length - 8
      : safeName.lastIndexOf('.'),
    stem = dot > 0 ? safeName.slice(0, dot) : safeName,
    extension = dot > 0 ? safeName.slice(dot) : '';
  let target = safeName;
  for (let index = 1; await browserFileExists(destinationDirectory, target); index++)
    target = `${stem}_${index}${extension}`;
  throwIfSyncCancelled(signal);
  const source = await candidate.ref.handle.getFile(),
    sourceBytes = new Uint8Array(await source.arrayBuffer());
  throwIfSyncCancelled(signal);
  const sourceHash = await sha256Bytes(sourceBytes),
    destination = await destinationDirectory.getFileHandle(target, { create: true }),
    writer = await destination.createWritable();
  await writer.write(sourceBytes);
  throwIfSyncCancelled(signal);
  await writer.close();
  try {
    const written = new Uint8Array(await (await destination.getFile()).arrayBuffer());
    throwIfSyncCancelled(signal);
    if ((await sha256Bytes(written)) !== sourceHash)
      throw new Error('The archived copy failed SHA-256 verification.');
    await candidate.ref.parent.removeEntry(candidate.ref.name);
  } catch (error) {
    await destinationDirectory.removeEntry(target).catch(() => undefined);
    throw error;
  }
  return `${archivePath}/${target}`;
}
export async function artifactEvidenceReference(
  root: StorageRoot,
  user: UserRecord,
  artifact: Artifact
) {
  const legacyFallback = `User Evidence/${safeFilePart(user.organization)}/${safeFilePart(user.last)}_${safeFilePart(user.first)}/${artifact.filename}`,
    path = (artifact.path || legacyFallback).replaceAll('\\', '/'),
    segments = path.split('/').filter(Boolean),
    name = segments.at(-1);
  if (
    !validManifestArtifactPath(path) ||
    name === undefined ||
    segments.some(segment => segment === '.' || segment === '..')
  )
    throw new Error(`The stored path for ${artifact.filename} is invalid.`);
  if (isPortableRoot(root))
    return {
      path,
      ref: {
        kind: 'portable',
        systemId: root.systemId,
        path,
        name
      } as PortableFileRef
    };
  let parent = root;
  for (const segment of segments.slice(0, -1)) parent = await parent.getDirectoryHandle(segment);
  const handle = await parent.getFileHandle(name);
  return { path, ref: { kind: 'browser', path, name, parent, handle } as BrowserFileRef };
}
export async function restoreDisabledSaarForReactivation(root: StorageRoot, user: UserRecord) {
  const candidate = user.artifacts
    .filter(
      artifact =>
        canonicalArtifactKind(artifact.kind) === 'SAAR' &&
        disabledSaarFilename(artifact.filename) &&
        !!parseDate(artifact.filename)
    )
    .sort(
      (left, right) => parseDate(right.filename)!.getTime() - parseDate(left.filename)!.getTime()
    )[0];
  if (!candidate)
    return {
      error:
        'No dated disabled SAAR is associated with this user record. Upload a newer active SAAR or retain the documented reactivation override.'
    };
  const own = saarLabelFromFilename(candidate.filename),
    role = own?.role ?? (user.roles.includes('Privileged') ? 'PRIV' : 'GEN'),
    filename = canonicalManualEvidenceFilename({
      filename: candidate.filename,
      kind: 'SAAR',
      last: user.last,
      first: user.first,
      organization: user.organization,
      role,
      privilegedType: own ? own.privilegedType : user.privilegedTypes[0]
    });
  if (!filename)
    return {
      error: `${candidate.filename}: The archived disabled SAAR could not be converted to the active filename standard.`
    };
  try {
    const located = await artifactEvidenceReference(root, user, candidate),
      target = preserveEvidenceExtension(located.path, filename),
      path = await withStorageMutationTimeout(`Restoring disabled SAAR ${candidate.filename}`, () =>
        relocateUserEvidenceFile(root, located.path, located.ref, user, 'SAAR', target)
      );
    return {
      artifact: {
        ...candidate,
        filename: target,
        path,
        storedAt: new Date().toISOString(),
        storedBy: currentActor(),
        source: 'Manual Update' as const
      },
      source: located.path,
      destination: path
    };
  } catch (error) {
    if (error instanceof SessionLeaseLostError) throw error;
    return {
      error: `${candidate.filename}: ${errorDetail(error, 'The disabled SAAR could not be restored to the active SAAR folder.')}`
    };
  }
}
export async function archiveAllUserEvidence(
  root: StorageRoot,
  user: UserRecord,
  systemUsers: UserRecord[],
  scanEvidence: (
    root: StorageRoot,
    onProgress?: (processed: number, total?: number, filename?: string) => void
  ) => Promise<DeleteEvidenceScanResult>,
  onProgress?: (processed: number, total?: number, filename?: string) => void
) {
  const ownershipUsers = systemUsers as DeletionEvidenceUser[],
    deletingUser = user as DeletionEvidenceUser,
    scanned = await scanEvidence(root, (processed, total) => onProgress?.(processed, total)),
    sources = [
      ...scanned.evidence,
      ...scanned.rejected.flatMap(item =>
        item.path && item.ref && acceptsEvidenceExtension(item.filename)
          ? [{ id: item.path, path: item.path, filename: item.filename, ref: item.ref }]
          : []
      )
    ],
    ambiguousScope = hasActiveDuplicateEvidenceScope(deletingUser, ownershipUsers),
    matching = distinctByPath(
      sources.filter(
        item =>
          !insideArchiveTree(item.path) &&
          !ambiguousScope &&
          allEvidenceKinds().some(kind =>
            filenameMatchesKind(item.filename, kind, deletingUser.systemId)
          ) &&
          evidenceBelongsToUserArchiveScope(
            {
              filename: item.filename,
              folderOrganization: organizationFromFolderPath(
                item.path,
                root.name,
                identityFromFilename(item.filename)
              )
            },
            user
          ) &&
          !activeUserProtectsEvidenceFromDeletion(
            {
              filename: item.filename,
              path: item.path,
              kind: allEvidenceKinds().find(kind =>
                filenameMatchesKind(item.filename, kind, deletingUser.systemId)
              )
            },
            deletingUser,
            ownershipUsers
          )
      )
    ),
    knownPaths = new Set(matching.map(item => scanPathKey(item.path))),
    errors: string[] = [],
    missingErrors: string[] = [],
    blockingErrors: string[] = [],
    portableExistenceChecks = new Map<string, Promise<boolean>>(),
    loadPortableExistence = isPortableRoot(root)
      ? async (path: string) =>
          (await portableRequest(root, `evidence-exists?path=${encodeURIComponent(path)}`)).json()
      : undefined;
  const recordArchiveError = (filename: string, error: unknown, fallback: string) => {
    const message = `${filename}: ${errorDetail(error, fallback)}`;
    errors.push(message);
    (isMissingEvidenceError(error) ? missingErrors : blockingErrors).push(message);
  };
  for (const artifact of user.artifacts) {
    try {
      const located = await artifactEvidenceReference(root, user, artifact);
      if (insideArchiveTree(located.path)) {
        if (loadPortableExistence)
          await verifyArchivedEvidenceExists(
            located.path,
            loadPortableExistence,
            portableExistenceChecks
          );
        continue;
      }
      if (
        activeUserProtectsEvidenceFromDeletion(
          { filename: artifact.filename, path: located.path, kind: artifact.kind },
          deletingUser,
          ownershipUsers
        )
      )
        continue;
      if (!knownPaths.has(scanPathKey(located.path))) {
        matching.push({
          id: located.path,
          path: located.path,
          filename: artifact.filename,
          ref: located.ref
        });
        knownPaths.add(scanPathKey(located.path));
      }
    } catch (error) {
      recordArchiveError(
        artifact.filename,
        error,
        'The recorded evidence could not be located for archiving.'
      );
    }
  }
  const moved: { source: string; destination: string }[] = [];
  let processed = 0;
  for (const item of matching) {
    const kind =
      allEvidenceKinds().find(value =>
        filenameMatchesKind(item.filename, value, deletingUser.systemId)
      ) ?? 'Associated Evidence';
    try {
      const destination = await withStorageMutationTimeout(`Archiving ${item.filename}`, signal =>
        archiveEvidence(
          root,
          {
            id: `delete:${user.id}:${item.path}`,
            userId: user.id,
            kind,
            filename: item.filename,
            path: item.path,
            currentFilename: item.filename,
            ref: item.ref
          },
          signal
        )
      );
      moved.push({ source: item.path, destination });
    } catch (error) {
      if (error instanceof SessionLeaseLostError) throw error;
      recordArchiveError(item.filename, error, 'The associated evidence could not be archived.');
    } finally {
      processed++;
      onProgress?.(processed, matching.length, item.filename);
    }
  }
  return { moved, errors, missingErrors, blockingErrors, scanned: scanned.scanned };
}
export function archivedCollisionNameMatches(
  expected: string,
  actual: string,
  allowSuffix: boolean
) {
  if (expected.toUpperCase() === actual.toUpperCase()) return true;
  if (!allowSuffix) return false;
  const extension = expected.toLowerCase().endsWith('.pdf.zip')
      ? expected.slice(-8)
      : expected.slice(expected.lastIndexOf('.')),
    stem = expected.slice(0, -extension.length);
  if (!actual.toLowerCase().endsWith(extension.toLowerCase())) return false;
  return new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_\\d+$`, 'i').test(
    actual.slice(0, -extension.length)
  );
}
export async function browserArchiveEvidence(
  root: FileSystemDirectoryHandle,
  organization: string,
  signal?: AbortSignal
) {
  const scope = await browserOrganizationScope(root, organization),
    pending: { directory: FileSystemDirectoryHandle; path: string; depth: number }[] = [];
  for await (const [name, entry] of (scope.directory as DirectoryWithEntries).entries())
    if (entry.kind === 'directory' && name.trim().toLowerCase().endsWith(' archive'))
      pending.push({
        directory: entry as FileSystemDirectoryHandle,
        path: `${scope.path}/${name}`,
        depth: 0
      });
  const result: ScannedEvidence[] = [];
  for (let current = pending.pop(); current; current = pending.pop()) {
    throwIfSyncCancelled(signal);
    if (current.depth > 25)
      throw new Error(`${organization} Archive exceeds the folder nesting limit.`);
    for await (const [name, entry] of (current.directory as DirectoryWithEntries).entries()) {
      throwIfSyncCancelled(signal);
      const path = `${current.path}/${name}`;
      if (entry.kind === 'directory') {
        pending.push({
          directory: entry as FileSystemDirectoryHandle,
          path,
          depth: current.depth + 1
        });
        continue;
      }
      if (!acceptsEvidenceExtension(name)) continue;
      if (result.length >= 100000)
        throw new Error(`${organization} Archive exceeds the file recovery limit.`);
      result.push({
        id: path,
        path,
        filename: name,
        ref: {
          kind: 'browser',
          path,
          name,
          parent: current.directory,
          handle: entry as FileSystemFileHandle
        }
      });
    }
  }
  return result;
}
export async function restoreActiveArchivedEvidence(
  root: StorageRoot,
  sourceUsers: UserRecord[],
  signal?: AbortSignal,
  organization?: string
): Promise<{ users: UserRecord[]; result: ActiveEvidenceRecovery }> {
  const eligible = sourceUsers
    .filter(
      user =>
        !user.disabled &&
        (!organization || user.organization.toUpperCase() === organization.toUpperCase())
    )
    .flatMap(user =>
      user.artifacts.map(artifact => ({
        userId: user.id,
        organization: user.organization,
        kind: canonicalArtifactKind(artifact.kind),
        filename: artifact.filename,
        sha256: artifact.sha256,
        path: artifact.path
      }))
    );
  if (!eligible.length)
    return { users: sourceUsers, result: { restored: [], errors: [], checked: 0 } };
  let result: ActiveEvidenceRecovery;
  if (isPortableRoot(root)) {
    try {
      const response = await portableRequest(root, 'restore-active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: eligible }),
        signal
      });
      // Not yet decoded: the launcher echoes the request's own items back, nulls included, and a strict decoder
      // could refuse replies the app accepts today. Needs checking on Windows first.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- see above
      result = (await response.json()) as ActiveEvidenceRecovery;
    } catch (error) {
      throwIfSyncCancelled(signal);
      result = {
        restored: [],
        errors: [
          {
            userId: '',
            filename: 'Archive Recovery Scan',
            message: errorDetail(
              error,
              'The Archive recovery scan could not be completed. Sync continued without moving archived evidence.'
            )
          }
        ],
        checked: eligible.length
      };
    }
  } else {
    const restored: ActiveEvidenceRecovery['restored'] = [],
      errors: ActiveEvidenceRecovery['errors'] = [],
      archiveCache = new Map<string, ScannedEvidence[]>();
    for (const item of eligible) {
      throwIfSyncCancelled(signal);
      try {
        if (
          item.path &&
          !item.path
            .replaceAll('\\', '/')
            .split('/')
            .slice(0, -1)
            .some(part => part.toLowerCase().endsWith(' archive'))
        ) {
          try {
            const located = await artifactEvidenceReference(
                root,
                sourceUsers.find(user => user.id === item.userId)!,
                item
              ),
              file = await evidenceFile(located.ref, signal);
            if (file.size >= 0) {
              restored.push({
                ...item,
                source: located.path,
                path: located.path,
                alreadyActive: true
              });
              continue;
            }
          } catch {}
        }
        let archived = archiveCache.get(item.organization);
        if (!archived) {
          archived = await browserArchiveEvidence(root, item.organization, signal);
          archiveCache.set(item.organization, archived);
        }
        const nameMatches = archived.filter(candidate =>
            archivedCollisionNameMatches(item.filename, candidate.filename, !!item.sha256)
          ),
          verified: ScannedEvidence[] = [];
        for (const candidate of nameMatches) {
          if (
            !item.sha256 ||
            (await hashEvidenceContainer(candidate.ref, candidate.filename, signal)) ===
              item.sha256.toLowerCase()
          )
            verified.push(candidate);
        }
        const [candidate] = verified;
        if (!candidate) continue;
        if (verified.length > 1)
          throw new Error(
            'More than one archived file matches this active evidence association. Resolve the duplicate in Clean Up before recovery.'
          );
        const scope = await browserOrganizationScope(root, item.organization),
          folder = organizationArtifactStorageFolder(item.kind, item.organization);
        if (!folder) throw new Error('The associated evidence document type is invalid.');
        const directory = await scope.directory.getDirectoryHandle(folder, { create: true }),
          targetPath = `${scope.path}/${folder}/${item.filename}`,
          source = await evidenceFile(candidate.ref, signal),
          sourceBytes = new Uint8Array(await source.arrayBuffer()),
          sourceHash = await sha256Bytes(sourceBytes);
        if (await browserFileExists(directory, item.filename)) {
          const existing = await directory.getFileHandle(item.filename),
            existingBytes = new Uint8Array(await (await existing.getFile()).arrayBuffer());
          if ((await sha256Bytes(existingBytes)) !== sourceHash)
            throw new Error(
              'The active document-type folder already contains a different file with this associated filename.'
            );
          restored.push({ ...item, source: candidate.path, path: targetPath, alreadyActive: true });
          continue;
        }
        const destination = await directory.getFileHandle(item.filename, { create: true }),
          writer = await destination.createWritable();
        try {
          await writer.write(sourceBytes);
          await writer.close();
          const written = new Uint8Array(await (await destination.getFile()).arrayBuffer());
          if ((await sha256Bytes(written)) !== sourceHash)
            throw new Error('The restored active evidence failed its SHA-256 integrity check.');
          if (isPortableFile(candidate.ref))
            throw new Error('The selected Archive file does not belong to this browser folder.');
          await candidate.ref.parent.removeEntry(candidate.ref.name);
          restored.push({ ...item, source: candidate.path, path: targetPath });
        } catch (error) {
          await writer.abort().catch(() => undefined);
          await directory.removeEntry(item.filename).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        if (error instanceof SessionLeaseLostError) throw error;
        errors.push({
          userId: item.userId,
          filename: item.filename,
          message: errorDetail(error, 'Active evidence recovery failed.')
        });
      }
    }
    result = { restored, errors, checked: eligible.length };
  }
  const pathByAssociation = new Map(
      result.restored.map(item => [
        `${item.userId}\0${canonicalArtifactKind(item.kind)}\0${item.filename.toUpperCase()}`,
        item.path
      ])
    ),
    users = sourceUsers.map(user => ({
      ...user,
      artifacts: user.artifacts.map(artifact => {
        const path = pathByAssociation.get(
          `${user.id}\0${canonicalArtifactKind(artifact.kind)}\0${artifact.filename.toUpperCase()}`
        );
        return path ? { ...artifact, path } : artifact;
      })
    }));
  return { users, result };
}
