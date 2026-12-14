// Evidence files, storing uploaded evidence, reconciling launcher writes, and moving or relabeling a user's evidence, for both launcher and browser folders.
// Split unchanged out of evidence-storage.ts.
import { InputError } from '../lib/input-error.ts';
import { waitForEvidenceReceipt } from '../application/publication-progress.ts';
import { sha256Bytes } from '../application/backup-utils.ts';
import { validOrganizationFolderName } from '../application/document-renamer-utils.ts';
import {
  assertDigitalSignature,
  evidenceFileLimit,
  inspectEvidenceBytes,
  validateReadableOrStrictEncryptedEvidence
} from '../application/evidence-validation.ts';
import { manualEvidenceTarget, organizationArtifactStorageFolder } from '../lib/filename-utils.ts';
import { withOperationTimeout } from '../lib/operation-timeout.ts';
import {
  PortableRequestTimeoutError,
  SessionLeaseLostError
} from '../lib/portable-request-utils.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import type { Artifact, UserRecord } from '../domain/tracker-models.ts';
import type {
  EvidenceHandle,
  PortableRoot,
  StorageRoot
} from '../application/tracker-workflow-types.ts';
import { relabelArtifactsForUserIdentity } from '../application/user-information-edit.ts';
import { browserFileExists } from '../application/browser-rework.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import {
  decodeEvidenceFilenameResponse,
  decodeEvidenceStatusResponse,
  decodePathMutationResponse,
  decodeStoredEvidenceResponse
} from '../infrastructure/portable-contracts.ts';
import {
  currentActor,
  isPortableRoot,
  portableRequest,
  requireActiveLease
} from './storage-session.ts';
import { kindLabelFor, requirementPolicyFor } from '../domain/user-requirements.ts';
import { signatureRequiredFor } from '../lib/evidence-signature.ts';
import { signatureRequiredKindsUnder } from '../domain/requirement-policy.ts';
import { isPortableFile, safeFilePart, scanPathKey } from './system-storage.ts';
import { zipFiles } from './evidence-reading.ts';
import { artifactEvidenceReference } from './evidence-archive.ts';

export type StoredEvidenceResult = { filename: string; path: string; sha256: string };
export function evidenceStoragePath(
  user: Pick<UserRecord, 'organization'>,
  kind: string,
  filename: string
) {
  const folder = organizationArtifactStorageFolder(kind, user.organization);
  if (!folder) throw new Error(`No canonical folder is configured for ${kind}.`);
  return `Organizations/${safeFilePart(user.organization)}/${folder}/${filename}`;
}
export async function reconcilePortableEvidenceWrite(
  root: PortableRoot,
  user: Pick<UserRecord, 'organization' | 'last' | 'first'>,
  kind: string,
  filename: string,
  sha256: string,
  signal?: AbortSignal
) {
  const query = `evidence-status?organization=${encodeURIComponent(user.organization)}&kind=${encodeURIComponent(kind)}&filename=${encodeURIComponent(filename)}&sha256=${encodeURIComponent(sha256)}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    throwIfSyncCancelled(signal);
    if (attempt) await waitForEvidenceReceipt(500 * attempt, signal);
    try {
      const response = await portableRequest(root, query, { signal }),
        result = await decodeJsonResponse(
          response,
          'Evidence status',
          decodeEvidenceStatusResponse
        );
      if (
        result.stored &&
        result.filename === filename &&
        result.sha256.toLowerCase() === sha256.toLowerCase()
      )
        return {
          filename: result.filename,
          path: result.path,
          sha256: result.sha256
        } as StoredEvidenceResult;
    } catch (error) {
      if (error instanceof SessionLeaseLostError) throw error;
    }
  }
  return null;
}
export async function reconcilePortablePdfEvidenceWrite(
  root: PortableRoot,
  user: Pick<UserRecord, 'organization' | 'last' | 'first'>,
  kind: string,
  filename: string,
  pdfSha256: string,
  signal?: AbortSignal
) {
  const query = `evidence-pdf-status?organization=${encodeURIComponent(user.organization)}&kind=${encodeURIComponent(kind)}&filename=${encodeURIComponent(filename)}&sha256=${encodeURIComponent(pdfSha256)}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    throwIfSyncCancelled(signal);
    if (attempt) await waitForEvidenceReceipt(500 * attempt, signal);
    try {
      const response = await portableRequest(root, query, { signal }),
        result = await decodeJsonResponse(
          response,
          'PDF evidence status',
          decodeEvidenceStatusResponse
        );
      if (
        result.stored &&
        result.filename === filename &&
        result.pdfSha256?.toLowerCase() === pdfSha256.toLowerCase()
      )
        return {
          filename: result.filename,
          path: result.path,
          sha256: result.sha256
        } as StoredEvidenceResult;
    } catch (error) {
      if (error instanceof SessionLeaseLostError) throw error;
    }
  }
  return null;
}
/** A problem reading the chosen file itself (not a PDF, damaged) is reported as an input problem. */
const asInputError = <T>(read: () => T): T => {
  try {
    return read();
  } catch (error) {
    throw new InputError(error instanceof Error ? error.message : String(error));
  }
};
/** The evidence type an upload must be signed as, when the user's system requires that type to be digitally signed. */
export const uploadSignatureRequirement = (systemId: string | undefined, kind: string) =>
  signatureRequiredFor(
    kind,
    signatureRequiredKindsUnder(requirementPolicyFor(systemId)),
    required => kindLabelFor(required, systemId)
  );
export async function validateManualEvidenceSelection(
  user: Pick<UserRecord, 'organization' | 'last' | 'first' | 'roles' | 'privilegedTypes'> & {
    systemId?: string;
  },
  kind: string,
  source: File,
  disabledSaar = false
) {
  if (source.size > evidenceFileLimit)
    throw new InputError(`${source.name} exceeds the 100 MB file limit.`);
  const bytes = await withOperationTimeout(async () => new Uint8Array(await source.arrayBuffer()), {
      timeoutMs: 120000,
      message: `${source.name} could not be inspected within two minutes.`
    }),
    inspected = asInputError(() => inspectEvidenceBytes(source.name, bytes)),
    canonicalName = manualEvidenceTarget(
      user,
      kind,
      { filename: source.name, pdfName: inspected.pdfName },
      disabledSaar
    );
  if (!canonicalName)
    throw new InputError(
      `Document Renamer could not produce a valid ${kind} filename. Confirm the user name, organization, account type, and a complete evidence date that is not in the future before selecting this file.`
    );
  // When the system requires this type to be digitally signed, an unsigned file is refused as soon as it is chosen.
  try {
    await assertDigitalSignature(
      inspected,
      source.name,
      uploadSignatureRequirement(user.systemId, kind)
    );
  } catch (error) {
    throw new InputError(error instanceof Error ? error.message : String(error));
  }
  return { canonicalName, pdfName: inspected.pdfName };
}
export async function storeEvidence(
  root: StorageRoot,
  user: Pick<UserRecord, 'organization' | 'last' | 'first' | 'roles' | 'privilegedTypes'> & {
    systemId?: string;
  },
  kind: string,
  source: File,
  signal?: AbortSignal,
  disabledSaar = false
): Promise<StoredEvidenceResult> {
  throwIfSyncCancelled(signal);
  await requireActiveLease(root);
  if (!validOrganizationFolderName(user.organization))
    throw new Error('Select or create a valid organization before storing evidence.');
  if (source.size > evidenceFileLimit)
    throw new Error(`${source.name} exceeds the 100 MB file limit.`);
  const sourceBytes = await withOperationTimeout(
    async operationSignal => {
      throwIfSyncCancelled(operationSignal);
      return new Uint8Array(await source.arrayBuffer());
    },
    { timeoutMs: 120000, message: `${source.name} could not be read within two minutes.`, signal }
  );
  throwIfSyncCancelled(signal);
  const inspected = inspectEvidenceBytes(source.name, sourceBytes),
    sourcePath = `Organizations/${safeFilePart(user.organization)}/${source.name}`;
  await withOperationTimeout(
    () =>
      validateReadableOrStrictEncryptedEvidence(
        inspected,
        source.name,
        sourcePath,
        '',
        {
          last: user.last,
          first: user.first,
          organization: user.organization,
          kind,
          systemId: user.systemId
        },
        { signatureRequiredFor: uploadSignatureRequirement(user.systemId, kind) }
      ),
    {
      timeoutMs: 120000,
      message: `${source.name} PDF validation did not finish within two minutes. The file was not stored.`,
      signal
    }
  );
  throwIfSyncCancelled(signal);
  const canonicalZipName = manualEvidenceTarget(
    user,
    kind,
    { filename: source.name, pdfName: inspected.pdfName },
    disabledSaar
  );
  if (!canonicalZipName)
    throw new Error(
      `Document Renamer could not produce a valid ${kind} filename. Check that the evidence date is not in the future. The file was not stored.`
    );
  const zipName = canonicalZipName,
    entryName = canonicalZipName.replace(/\.zip$/i, ''),
    alreadyCanonical =
      inspected.kind === 'zip' &&
      source.name.toUpperCase() === canonicalZipName.toUpperCase() &&
      inspected.pdfName.toUpperCase() === entryName.toUpperCase(),
    path = evidenceStoragePath(user, kind, zipName);
  if (isPortableRoot(root)) {
    if (alreadyCanonical) {
      const writeBytes = new Uint8Array(sourceBytes.byteLength);
      writeBytes.set(sourceBytes);
      const sha256 = await sha256Bytes(writeBytes),
        query = `evidence?organization=${encodeURIComponent(user.organization)}&kind=${encodeURIComponent(kind)}&filename=${encodeURIComponent(zipName)}`;
      try {
        const response = await portableRequest(root, query, {
            method: 'POST',
            body: new Blob([writeBytes]),
            signal
          }),
          result = await decodeJsonResponse(
            response,
            'Evidence storage',
            decodeEvidenceFilenameResponse
          );
        if (result.filename !== zipName)
          throw new Error('The Windows launcher returned an unexpected stored evidence filename.');
        return { filename: zipName, path, sha256 };
      } catch (error) {
        if (!(
          error instanceof PortableRequestTimeoutError ||
          (error instanceof Error && /stopped responding during evidence/i.test(error.message))
        ))
          throw error;
        const reconciled = await reconcilePortableEvidenceWrite(
          root,
          user,
          kind,
          zipName,
          sha256,
          signal
        );
        if (reconciled) return reconciled;
        throw error;
      }
    }
    const pdfUploadBytes = new Uint8Array(inspected.pdfBytes.byteLength);
    pdfUploadBytes.set(inspected.pdfBytes);
    const pdfSha256 = await sha256Bytes(pdfUploadBytes),
      query = `evidence-pdf?organization=${encodeURIComponent(user.organization)}&kind=${encodeURIComponent(kind)}&filename=${encodeURIComponent(zipName)}`;
    try {
      const response = await portableRequest(root, query, {
          method: 'POST',
          body: new Blob([pdfUploadBytes]),
          signal
        }),
        result = await decodeJsonResponse(
          response,
          'PDF evidence storage',
          decodeStoredEvidenceResponse
        );
      if (result.filename !== zipName)
        throw new Error('The Windows launcher returned an invalid stored evidence receipt.');
      return { filename: result.filename, path: result.path || path, sha256: result.sha256 };
    } catch (error) {
      if (!(
        error instanceof PortableRequestTimeoutError ||
        (error instanceof Error && /stopped responding during evidence-pdf/i.test(error.message))
      ))
        throw error;
      const reconciled = await reconcilePortablePdfEvidenceWrite(
        root,
        user,
        kind,
        zipName,
        pdfSha256,
        signal
      );
      if (reconciled) return reconciled;
      throw error;
    }
  }
  const compressed = alreadyCanonical
      ? sourceBytes
      : await zipFiles({ [entryName]: inspected.pdfBytes }),
    writeBytes = new Uint8Array(compressed.byteLength);
  writeBytes.set(compressed);
  throwIfSyncCancelled(signal);
  const sha256 = await sha256Bytes(writeBytes),
    evidence = await root.getDirectoryHandle('Organizations', { create: true }),
    organizationDir = await evidence.getDirectoryHandle(safeFilePart(user.organization), {
      create: true
    }),
    folder = organizationArtifactStorageFolder(kind, user.organization);
  if (!folder) throw new Error(`No canonical folder is configured for ${kind}.`);
  const documentDir = await organizationDir.getDirectoryHandle(folder, { create: true }),
    out = await documentDir.getFileHandle(zipName, { create: true });
  await withOperationTimeout(
    async operationSignal => {
      const writer = await out.createWritable();
      try {
        await writer.write(writeBytes);
        throwIfSyncCancelled(operationSignal);
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => undefined);
        throw error;
      }
      const stored = await out.getFile(),
        storedBytes = new Uint8Array(await stored.arrayBuffer());
      throwIfSyncCancelled(operationSignal);
      if (stored.size !== writeBytes.byteLength || (await sha256Bytes(storedBytes)) !== sha256)
        throw new Error('The stored evidence failed its SHA-256 verification.');
    },
    {
      timeoutMs: 120000,
      message: `${kind} storage did not finish within two minutes. Run Sync to reconcile any completed write.`,
      signal
    }
  );
  return { filename: zipName, path, sha256 };
}
export async function storeEvidenceArtifact(
  root: StorageRoot,
  user: UserRecord,
  kind: string,
  file: File,
  source: 'Manual Add' | 'Manual Update',
  disabledSaar = false
) {
  const stored = await storeEvidence(root, user, kind, file, undefined, disabledSaar);
  return {
    kind,
    ...stored,
    storedAt: new Date().toISOString(),
    storedBy: currentActor(),
    source
  } as Artifact;
}
export async function relocateUserEvidenceFile(
  root: StorageRoot,
  sourcePath: string,
  sourceRef: EvidenceHandle,
  targetUser: Pick<UserRecord, 'organization'>,
  kind: string,
  targetFilename: string,
  expectedSha256 = ''
) {
  await requireActiveLease(root);
  const targetPath = evidenceStoragePath(targetUser, kind, targetFilename),
    normalizedSource = scanPathKey(sourcePath),
    normalizedTarget = scanPathKey(targetPath);
  if (normalizedSource === normalizedTarget) return targetPath;
  if (isPortableRoot(root)) {
    const response = await portableRequest(
        root,
        `relabel-user-evidence?path=${encodeURIComponent(sourcePath)}&organization=${encodeURIComponent(targetUser.organization)}&kind=${encodeURIComponent(kind)}&filename=${encodeURIComponent(targetFilename)}&sha256=${encodeURIComponent(expectedSha256)}`,
        { method: 'POST' }
      ),
      result = await decodeJsonResponse(
        response,
        'Evidence reassignment',
        decodePathMutationResponse('path', 'Evidence reassignment')
      );
    if (result.collision)
      throw new Error(
        `The edit would overwrite existing evidence at ${result.existing}. Resolve that file collision before changing this user.`
      );
    if (result.missing) throw new Error('The file is no longer at its recorded location.');
    return result.path;
  }
  if (isPortableFile(sourceRef))
    throw new Error('The selected evidence file does not belong to this browser folder.');
  const organizations = await root.getDirectoryHandle('Organizations', { create: true }),
    organization = await organizations.getDirectoryHandle(safeFilePart(targetUser.organization), {
      create: true
    }),
    folder = organizationArtifactStorageFolder(kind, targetUser.organization);
  if (!folder) throw new Error(`No canonical folder is configured for ${kind}.`);
  const directory = await organization.getDirectoryHandle(folder, { create: true });
  if (await browserFileExists(directory, targetFilename))
    throw new Error(
      `The edit would overwrite existing evidence at ${targetPath}. Resolve that file collision before changing this user.`
    );
  const source = await sourceRef.handle.getFile(),
    sourceBytes = new Uint8Array(await source.arrayBuffer()),
    sourceHash = await sha256Bytes(sourceBytes),
    destination = await directory.getFileHandle(targetFilename, { create: true }),
    writer = await destination.createWritable();
  try {
    await writer.write(sourceBytes);
    await writer.close();
    const storedBytes = new Uint8Array(await (await destination.getFile()).arrayBuffer());
    if ((await sha256Bytes(storedBytes)) !== sourceHash)
      throw new Error('The relabeled evidence failed its SHA-256 integrity check.');
    await sourceRef.parent.removeEntry(sourceRef.name);
  } catch (error) {
    await writer.abort().catch(() => undefined);
    await directory.removeEntry(targetFilename).catch(() => undefined);
    throw error;
  }
  return targetPath;
}
export async function relabelUserArtifacts(
  root: StorageRoot,
  previous: UserRecord,
  next: UserRecord
) {
  return relabelArtifactsForUserIdentity(
    previous,
    next,
    artifact => artifactEvidenceReference(root, previous, artifact),
    (artifact, filename, located) =>
      relocateUserEvidenceFile(
        root,
        located.path,
        located.ref,
        next,
        artifact.kind,
        filename,
        artifact.sha256
      )
  );
}
