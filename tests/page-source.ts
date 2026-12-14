import { readFileSync } from 'node:fs';
import ts from 'typescript';

/** evidence-storage.ts and the modules split out of it, which it re-exports. */
export const evidenceStorageFiles = [
  '../app/services/evidence-storage.ts',
  '../app/services/evidence-reading.ts',
  '../app/services/evidence-upload.ts',
  '../app/services/evidence-folders.ts',
  '../app/services/evidence-archive.ts',
  '../app/services/evidence-rework.ts',
  '../app/services/evidence-organize.ts',
  '../app/services/evidence-locations.ts',
  '../app/services/evidence-batches.ts'
] as const;

/** The evidence storage service as one source, for checks written before it was split. */
export function readEvidenceStorageSource() {
  return evidenceStorageFiles
    .map(file => readFileSync(new URL(file, import.meta.url), 'utf8'))
    .join('\n');
}

/** app/page.tsx and the modules and pop-up windows split out of it, which structural tests read as one source. */
export const pageSourceFiles = [
  '../app/page.tsx',
  '../app/services/storage-session.ts',
  '../app/services/storage-maintenance-session.ts',
  '../app/services/reconciliation-session.ts',
  '../app/services/session-lifecycle.ts',
  '../app/services/session-shutdown.ts',
  '../app/services/user-record-session.ts',
  '../app/services/system-record-session.ts',
  '../app/services/folder-mapping.ts',
  '../app/services/workspace-publication.ts',
  '../app/services/access-mode-session.ts',
  '../app/services/notification-drafts.ts',
  '../app/services/organization-notice-drafts.ts',
  '../app/services/startup-restore.ts',
  '../app/services/lease-watch.ts',
  '../app/services/background-save.ts',
  '../app/services/session-change-watch.ts',
  '../app/services/sync-scan.ts',
  '../app/services/sync-archive-candidates.ts',
  '../app/services/sync-session.ts',
  '../app/services/sync-identity.ts',
  '../app/services/sync-collision-review.ts',
  '../app/services/sync-evidence-matching.ts',
  '../app/services/sync-new-users.ts',
  '../app/services/sync-filename-normalization.ts',
  '../app/services/sync-content-renames.ts',
  '../app/services/sync-saar-preparation.ts',
  '../app/services/sync-saar-classification.ts',
  '../app/services/sync-rework-promotion.ts',
  '../app/services/sync-identity-groups.ts',
  '../app/services/sync-duplicate-candidates.ts',
  '../app/services/sync-apply-collisions.ts',
  '../app/services/sync-apply-moves.ts',
  '../app/services/sync-apply-records.ts',
  '../app/services/sync-apply-verification.ts',
  '../app/services/system-storage.ts',
  ...evidenceStorageFiles,
  '../app/services/page-helpers.ts',
  '../app/services/renamer-analysis.ts',
  '../app/services/report-presets.ts',
  '../app/components/CleanupPagination.tsx',
  '../app/components/SyncReview.tsx',
  '../app/components/DocumentRenamerModal.tsx',
  '../app/components/SystemsModal.tsx',
  '../app/components/EvidenceUnarchiveModal.tsx',
  '../app/components/AddUser.tsx',
  '../app/components/UserModal.tsx',
  '../app/components/MessageAutomation.tsx',
  '../app/components/ComplianceReportModal.tsx',
  '../app/components/UserDirectoryTable.tsx',
  '../app/components/ComplianceStatTiles.tsx',
  '../app/components/dialog-labels.ts',
  '../app/components/PageModals.tsx',
  '../app/services/directory-view.ts',
  '../app/services/storage-recovery-session.ts',
  '../app/services/session-runtime.ts',
  '../app/hooks/useDirectoryState.ts',
  '../app/components/UserDirectory.tsx',
  '../app/hooks/useDisplayPreferences.ts',
  '../app/hooks/useSyncJobCheckpoint.ts',
  '../app/services/last-results-session.ts',
  '../app/services/sync-launch.ts',
  '../app/services/directory-export.ts',
  '../app/hooks/useSelectedSystem.ts',
  '../app/hooks/useSystemCommitPayloads.ts',
  '../app/hooks/usePageDialogState.ts',
  '../app/hooks/usePageWindowEvents.ts',
  '../app/hooks/useComplianceHistoryRecording.ts',
  '../app/components/SyncScopeDialog.tsx'
] as const;

export function readPageSource() {
  return pageSourceFiles
    .map(file => readFileSync(new URL(file, import.meta.url), 'utf8'))
    .join('\n');
}

/**
 * The source of one named function in the page or a module split out of it, from `async function` or `function`
 * to its closing brace. Unlike slicing between two names, it still works when the function moves to another file.
 */
export function pageFunction(name: string) {
  for (const file of pageSourceFiles) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let found: string | undefined;
    const visit = (node: ts.Node) => {
      if (found) return;
      if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(source);
      else ts.forEachChild(node, visit);
    };
    visit(source);
    if (found) return found;
  }
  throw new Error(`function ${name} was not found in the page source files`);
}

/**
 * Applying a Sync review: applyVerifiedSync and the steps split out of it, in the order they run, so checks on the
 * whole apply workflow still see every step.
 */
export function syncApplySource() {
  return [
    'applyVerifiedSync',
    'resolveApprovedCollisions',
    'runApprovedEvidenceMoves',
    'applySyncReviewToUsers',
    'verifyAppliedSyncEvidence'
  ]
    .map(pageFunction)
    .join('\n');
}

/**
 * A Sync scan and review: syncMapped followed by the steps split out of it, in the order they run, so checks on the
 * whole Sync workflow still see every step.
 */
export function syncMappedSource() {
  return [
    'syncMapped',
    'normalizeSyncFilenames',
    'renameSyncEvidenceFromContent',
    'prepareSyncSaars',
    'classifyFlattenedSaars',
    'promoteCorrectedRework',
    'reviewSyncCollisions',
    'groupSyncIdentities',
    'matchSyncEvidence',
    'proposeSyncNewUsers',
    'findSyncDuplicateCandidates'
  ]
    .map(pageFunction)
    .join('\n');
}
