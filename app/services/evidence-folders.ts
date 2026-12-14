// Evidence files, organization folders and the managed evidence, Rework, and permanent SAAR archive paths, for both launcher and browser folders.
// Split unchanged out of evidence-storage.ts.
import {
  insideArchiveTree,
  organizationCleanupDirectory,
  organizationStorageLocation,
  validOrganizationFolderName
} from '../application/document-renamer-utils.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import { organizationArtifactStorageFolder } from '../lib/filename-utils.ts';
import type { StorageRoot } from '../application/tracker-workflow-types.ts';
import { hasReworkMarker } from '../lib/rework-marker.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import {
  decodeOrganizationList,
  decodeOrganizationResponse
} from '../infrastructure/portable-contracts.ts';
import {
  isPortableRoot,
  portableRequest,
  requireActiveLease,
  trackerWindow
} from './storage-session.ts';
import { evidenceKindsFor, retentionYearsFor } from '../domain/user-requirements.ts';
import { organizationIncomingDirectory, safeFilePart } from './system-storage.ts';

/** A browser folder only ever holds the active system, so its retention period is that system's. */
export const activeRetentionYears = () => retentionYearsFor(trackerWindow().__activeSystemId);
export async function ensureBrowserOrganizationDocumentFolders(
  directory: FileSystemDirectoryHandle,
  organization: string
) {
  await directory.getDirectoryHandle(`${safeFilePart(organization, 80)} Complete`, {
    create: true
  });
  for (const kind of evidenceKindsFor(trackerWindow().__activeSystemId)) {
    const folder = organizationArtifactStorageFolder(kind, organization);
    if (folder) await directory.getDirectoryHandle(folder, { create: true });
  }
}
export async function organizationFolderNames(
  root: StorageRoot,
  recordedOrganizations: string[] = []
) {
  if (isPortableRoot(root)) {
    const response = await portableRequest(root, 'organizations');
    return decodeJsonResponse(response, 'Organization listing', decodeOrganizationList);
  }
  return Array.from(new Set(recordedOrganizations.filter(validOrganizationFolderName))).sort(
    (a, b) => a.localeCompare(b)
  );
}
export async function createOrganizationFolder(root: StorageRoot, name: string) {
  const organization = oneLine(name);
  if (!validOrganizationFolderName(organization))
    throw new Error(
      'Enter a unique organization name that is not a document type or reserved storage folder.'
    );
  await requireActiveLease(root);
  if (isPortableRoot(root)) {
    const response = await portableRequest(
        root,
        `organizations?name=${encodeURIComponent(organization)}`,
        { method: 'POST' }
      ),
      result = await decodeJsonResponse(
        response,
        'Organization creation',
        decodeOrganizationResponse
      );
    return result.organization;
  }
  const directory = await root.getDirectoryHandle('Organizations', { create: true }),
    organizationDirectory = await directory.getDirectoryHandle(organization, { create: true });
  await ensureBrowserOrganizationDocumentFolders(organizationDirectory, organization);
  return organization;
}
export function managedEvidenceDirectory(name: string) {
  const value = name.trim().toLowerCase();
  return (
    [
      'system',
      'template',
      'error reports',
      'audit logs',
      'backup',
      'archive review',
      'rework',
      'reports',
      'sync journals',
      'storage transactions'
    ].includes(value) ||
    value.endsWith(' rework') ||
    value.endsWith(' archive')
  );
}
export function insideOrganizationRework(path: string) {
  return hasReworkMarker(path);
}
export function insideOrganizationIncoming(path: string) {
  return path.replaceAll('\\', '/').split('/').slice(0, -1).some(organizationIncomingDirectory);
}
export function insideActiveOrganizationFolder(path: string, rootFallback: string) {
  const location = organizationStorageLocation(path, rootFallback);
  return (
    !!location.relativeDirectory &&
    validOrganizationFolderName(location.organization) &&
    !insideOrganizationRework(path) &&
    !insideArchiveTree(path)
  );
}
export function permanentSaarArchiveDirectory(name: string) {
  const value = name.trim().toLowerCase();
  return value === 'saar archive' || value.endsWith(' saar archive');
}
export function insidePermanentSaarArchive(path: string) {
  return path.replaceAll('\\', '/').split('/').some(permanentSaarArchiveDirectory);
}
export async function browserPermanentSaarArchiveDirectory(
  root: FileSystemDirectoryHandle,
  path: string
) {
  const location = organizationCleanupDirectory(path, root.name, 'Archive'),
    folder = `${safeFilePart(location.organization, 60)} SAAR Archive`;
  let organizationDirectory = root;
  for (const segment of location.relativeDirectory.split('/').filter(Boolean))
    organizationDirectory = await organizationDirectory.getDirectoryHandle(segment);
  return {
    directory: await organizationDirectory.getDirectoryHandle(folder, { create: true }),
    path: [location.relativeDirectory, folder].filter(Boolean).join('/')
  };
}
