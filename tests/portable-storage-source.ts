import { readFileSync } from 'node:fs';

/**
 * PortableStorage.cs and the partial class files split out of it, in the order their members appeared in the
 * original file, so structural tests read the launcher's storage service as one source.
 */
export const portableStorageFiles = [
  'PortableStorage.cs',
  'PortableSyncIndex.cs',
  'PortableEvidenceOperations.cs',
  'PortableAuditLog.cs',
  'PortableLeases.cs',
  'PortableDatabaseSnapshots.cs',
  'PortablePublishedEvidence.cs',
  'PortableLocalWorkspace.cs',
  'PortableTransactions.cs',
  'PortablePaths.cs',
  'PortableDirectoryEnumeration.cs',
  'PortableFileValidation.cs'
] as const;

export function readPortableStorageSource() {
  return portableStorageFiles
    .map(file => readFileSync(new URL(`../portable-launcher/${file}`, import.meta.url), 'utf8'))
    .join('\n');
}
