import { readFileSync } from 'node:fs';
import ts from 'typescript';

/** app/page.tsx and the modules and pop-up windows split out of it, which structural tests read as one source. */
export const pageSourceFiles = [
  '../app/page.tsx',
  '../app/services/storage-session.ts',
  '../app/services/sync-session.ts',
  '../app/services/sync-renames.ts',
  '../app/services/sync-saar-preparation.ts',
  '../app/services/sync-organization-moves.ts',
  '../app/services/sync-collisions.ts',
  '../app/services/sync-identity.ts',
  '../app/services/sync-matching.ts',
  '../app/services/sync-new-users.ts',
  '../app/services/sync-review-stage.ts',
  '../app/services/sync-apply-discoveries.ts',
  '../app/services/sync-apply-moves.ts',
  '../app/services/sync-apply-users.ts',
  '../app/services/sync-apply-provenance.ts',
  '../app/services/sync-apply-records.ts',
  '../app/services/sync-apply-remaining.ts',
  '../app/services/sync-scan-portable.ts',
  '../app/services/sync-scan-browser.ts',
  '../app/services/workspace-session.ts',
  '../app/services/workspace-recovery.ts',
  '../app/services/workspace-publication.ts',
  '../app/services/workspace-shutdown.ts',
  '../app/services/workspace-map-folder.ts',
  '../app/services/record-edits.ts',
  '../app/services/record-user-edits.ts',
  '../app/services/reports-recovery.ts',
  '../app/services/backup-recovery.ts',
  '../app/services/page-actions.ts',
  '../app/services/page-effects.ts',
  '../app/services/mapped-workspace-restore.ts',
  '../app/services/session-effects.ts',
  '../app/services/directory-view.ts',
  '../app/hooks/useDirectoryState.ts',
  '../app/services/system-storage.ts',
  '../app/services/evidence-storage.ts',
  '../app/services/page-helpers.ts',
  '../app/services/renamer-analysis.ts',
  '../app/services/report-presets.ts',
  '../app/components/CleanupPagination.tsx',
  '../app/components/DirectoryStats.tsx',
  '../app/components/UserDirectory.tsx',
  '../app/components/PageModals.tsx',
  '../app/components/SyncReview.tsx',
  '../app/components/DocumentRenamerModal.tsx',
  '../app/components/SystemsModal.tsx',
  '../app/components/EvidenceUnarchiveModal.tsx',
  '../app/components/AddUser.tsx',
  '../app/components/UserModal.tsx',
  '../app/components/MessageAutomation.tsx',
  '../app/components/ComplianceReportModal.tsx'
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

/** The stage functions syncMapped calls, in the order it calls them. A new stage is added here. */
export const syncStages: readonly string[] = [
  'renameSyncEvidence',
  'prepareSyncSaars',
  'fileSyncEvidenceByOrganization',
  'reviewSyncCollisions',
  'resolveSyncIdentities',
  'matchSyncEvidenceToUsers',
  'proposeSyncNewUsers',
  'presentSyncReview'
];

/** The stage functions applyVerifiedSync calls, in the order it calls them. A new stage is added here. */
export const applyStages: readonly string[] = [
  'applyDiscoveriesAndCollisions',
  'moveVerifiedSyncEvidence',
  'updateVerifiedSyncUsers',
  'verifyVerifiedSyncProvenance',
  'buildVerifiedSyncRecords',
  'findVerifiedSyncRemaining'
];

/**
 * A function with each of its stage functions' source placed where it calls that stage, so tests of the flow see all
 * of it in run order wherever each stage lives.
 */
export function flowSource(name: string, stages: readonly string[]) {
  let flow = pageFunction(name);
  for (const stage of stages) {
    const call = flow.indexOf(`${stage}({`);
    if (call < 0) throw new Error(`${name} does not call ${stage}`);
    const lineStart = flow.lastIndexOf('\n', call) + 1;
    flow = `${flow.slice(0, lineStart)}${pageFunction(stage)}\n${flow.slice(lineStart)}`;
  }
  return flow;
}

/** syncMapped with its stages in run order. */
export function syncFlowSource() {
  return flowSource('syncMapped', syncStages);
}

/** applyVerifiedSync with its stages in run order. */
export function applyFlowSource() {
  return flowSource('applyVerifiedSync', applyStages);
}
