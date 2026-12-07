import { readFileSync } from 'node:fs';
import ts from 'typescript';

/** app/page.tsx and the modules and pop-up windows split out of it, which structural tests read as one source. */
export const pageSourceFiles = [
  '../app/page.tsx',
  '../app/services/storage-session.ts',
  '../app/services/sync-session.ts',
  '../app/services/sync-collisions.ts',
  '../app/services/workspace-session.ts',
  '../app/services/record-edits.ts',
  '../app/services/reports-recovery.ts',
  '../app/services/page-actions.ts',
  '../app/services/page-effects.ts',
  '../app/services/directory-view.ts',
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

/** The stage functions syncMapped calls, in the order it runs them. Each stage moved out of syncMapped is added here. */
export const syncStages: readonly string[] = ['reviewSyncCollisions'];

/**
 * syncMapped followed by its stage functions in run order, so tests of the Sync flow see all of it wherever each
 * stage lives.
 */
export function syncFlowSource() {
  return [pageFunction('syncMapped'), ...syncStages.map(pageFunction)].join('\n');
}
