import type { Dispatch, SetStateAction } from 'react';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import { saveLastResult, savedReconciliation } from '../application/last-results.ts';
import { type ScanRejection } from '../application/tracker-workflow-types.ts';
import { possibleDuplicateUserIssues } from '../application/user-match-service.ts';
import {
  reconcileEvidence,
  reconciliationIncludesEvidence,
  type ReconciliationIssue
} from '../application/workflow-utils.ts';
import { type LastResultsState } from '../components/LastResultsPanel.tsx';
import { notify } from '../components/NotificationCenter.tsx';
import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { errorDetail } from '../lib/error-utils.ts';
import { applicationVersion, complianceRuleSetVersion } from '../lib/version.ts';
import {
  hashEvidenceContainer,
  refreshEvidenceLocations,
  storeComplianceReport
} from './evidence-storage.ts';
import { outlookRequest, showOperationalError } from './page-helpers.ts';
import { appendAudit, currentActor, reportOperationalError, rootFor } from './storage-session.ts';
import { safeFilePart, scanPathKey } from './system-storage.ts';

/** What the reconciliation check uses from the page: its current state, setters, and page operations. */
export type ReconciliationContext = {
  effectiveSelected: string;
  failProcessing: (phase: string, detail: string) => void;
  finishProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
  reconciliationError: string;
  reconciliationIssues: ReconciliationIssue[];
  reconciliationLoading: boolean;
  setLastResults: Dispatch<SetStateAction<LastResultsState | null>>;
  setModal: (modal: 'reconciliation' | null) => void;
  setReconciliationError: Dispatch<SetStateAction<string>>;
  setReconciliationIssues: Dispatch<SetStateAction<ReconciliationIssue[]>>;
  setReconciliationLoading: Dispatch<SetStateAction<boolean>>;
  setReconciliationReportGenerating: Dispatch<SetStateAction<boolean>>;
  setReconciliationReportStatus: Dispatch<SetStateAction<string>>;
  setReconciliationSavedAt: Dispatch<SetStateAction<string>>;
  startProcessing: (
    title: string,
    phase: string,
    total?: number,
    unit?: string | number,
    legacyUnit?: string
  ) => void;
  system: SystemRecord | undefined;
  updateProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
  users: UserRecord[];
};

/**
 * The reconciliation check and its saved report. The page calls this on every render, so each function sees that
 * render's state, as it did when these were declared inside the page component.
 */
export function createReconciliationSession(context: ReconciliationContext) {
  const {
    effectiveSelected,
    failProcessing,
    finishProcessing,
    reconciliationError,
    reconciliationIssues,
    reconciliationLoading,
    setLastResults,
    setModal,
    setReconciliationError,
    setReconciliationIssues,
    setReconciliationLoading,
    setReconciliationReportGenerating,
    setReconciliationReportStatus,
    setReconciliationSavedAt,
    startProcessing,
    system,
    updateProcessing,
    users
  } = context;
  async function openReconciliation() {
    const root = rootFor(effectiveSelected);
    if (!root) {
      notify(
        'Map the selected information system folder before running reconciliation. Details: reconciliation requires access to the evidence folder. Audit: no mapped system audit log is available.',
        'warning',
        'Reconciliation Unavailable'
      );
      return;
    }
    setReconciliationIssues([]);
    setReconciliationError('');
    setReconciliationReportStatus('');
    setReconciliationSavedAt('');
    setReconciliationLoading(true);
    setModal('reconciliation');
    startProcessing('Reconciliation', 'Locating Recorded Evidence', undefined, 'files');
    try {
      const result = await refreshEvidenceLocations(root, (processed, total) =>
          updateProcessing('Locating Recorded Evidence', processed, total, undefined, 'files')
        ),
        systemRecords = users.filter(user => user.systemId === effectiveSelected),
        recordedEvidence = result.evidence.filter(item =>
          reconciliationIncludesEvidence(systemRecords, item)
        ),
        recordedRejected = result.rejected.filter(item =>
          reconciliationIncludesEvidence(systemRecords, item)
        ),
        hashedNames = new Set(
          systemRecords.flatMap(user =>
            user.artifacts
              .filter(artifact => !!artifact.sha256)
              .map(artifact => artifact.filename.toUpperCase())
          )
        ),
        hashTargets = recordedEvidence.filter(item => hashedNames.has(item.filename.toUpperCase())),
        hashResults = await mapWithConcurrency(
          hashTargets,
          4,
          async item => {
            try {
              return { item, sha256: await hashEvidenceContainer(item.ref, item.filename) };
            } catch (error) {
              return {
                item,
                error: errorDetail(
                  error,
                  'The recorded evidence could not be hashed within the safety limit.'
                )
              };
            }
          },
          {
            onCompleted: (completed, total, index) =>
              updateProcessing(
                'Hashing Recorded Evidence',
                completed,
                total,
                hashTargets[index].filename,
                'files'
              )
          }
        ),
        hashes = new Map(
          hashResults
            .filter(result => 'sha256' in result)
            .map(result => [scanPathKey(result.item.path), result.sha256!])
        ),
        hashFailures: ScanRejection[] = hashResults
          .filter(result => 'error' in result)
          .map(result => ({
            filename: result.item.filename,
            path: result.item.path,
            ref: result.item.ref,
            reason:
              result.error ?? 'The recorded evidence could not be hashed within the safety limit.'
          })),
        evidenceWithHashes = recordedEvidence.map(item => {
          const base = {
              filename: item.filename,
              path: item.path,
              folderOrganization: organizationFromFolderPath(item.path, root.name)
            },
            sha256 = hashes.get(scanPathKey(item.path));
          return sha256 ? { ...base, sha256 } : base;
        }),
        issues = [
          ...reconcileEvidence(systemRecords, evidenceWithHashes, [
            ...recordedRejected,
            ...hashFailures
          ]),
          ...possibleDuplicateUserIssues(systemRecords)
        ],
        ignoredCount =
          result.evidence.length -
          recordedEvidence.length +
          result.rejected.length -
          recordedRejected.length;
      setReconciliationIssues(issues);
      const request = outlookRequest(effectiveSelected);
      if (request) {
        const saved = savedReconciliation(
          effectiveSelected,
          issues,
          result.scanned,
          currentActor()
        );
        void saveLastResult(request, saved)
          .then(() => setLastResults(current => current && { ...current, reconciliation: saved }))
          .catch(() => undefined);
      }
      finishProcessing(
        hashFailures.length
          ? 'Reconciliation Complete With Read Errors'
          : 'Reconciliation Complete',
        result.scanned,
        result.scanned,
        `${issues.length} review item${issues.length === 1 ? '' : 's'} found; ${ignoredCount} excluded item${ignoredCount === 1 ? ' was' : 's were'} ignored; ${hashFailures.length} read error${hashFailures.length === 1 ? ' was' : 's were'} listed.`,
        'files'
      );
    } catch (error) {
      const reported = await reportOperationalError(
        'Reconciliation failed.',
        error,
        effectiveSelected,
        { fallback: 'Reconciliation could not be completed.' }
      );
      setReconciliationError(reported.message);
      failProcessing('Reconciliation Failed', reported.message);
    } finally {
      setReconciliationLoading(false);
    }
  }
  async function generateReconciliationReport() {
    const selectedSystem = system,
      root = rootFor(effectiveSelected);
    if (!selectedSystem || !root || reconciliationLoading || reconciliationError) return;
    setReconciliationReportGenerating(true);
    setReconciliationReportStatus('');
    startProcessing('Reconciliation Report', 'Generating PDF', 0, 3, 'steps');
    try {
      const generatedAtUtc = new Date().toISOString(),
        reportId = `REC-${generatedAtUtc.replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        filename = `Reconciliation-Report_${safeFilePart(selectedSystem.name, 60)}_${reportId}.pdf`,
        { createReconciliationReportPdf } = await import('../application/reconciliation-report.ts'),
        bytes = await createReconciliationReportPdf({
          reportId,
          generatedAtUtc,
          operator: currentActor(),
          applicationVersion,
          ruleSetVersion: complianceRuleSetVersion,
          informationSystem: selectedSystem.name,
          mappedFolder: root.name,
          issues: reconciliationIssues
        });
      updateProcessing('Storing Verified Report', 1, 3, filename, 'steps');
      const stored = await storeComplianceReport(root, filename, bytes);
      if (
        !(await appendAudit(
          `GENERATE RECONCILIATION REPORT: report ${reportId}; file ${stored.filename}; SHA-256 ${stored.sha256}; ${reconciliationIssues.length} findings`,
          selectedSystem.id
        ))
      )
        throw new Error('The report was stored, but its audit entry could not be written.');
      updateProcessing('Downloading Report', 2, 3, filename, 'steps');
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const link = document.createElement('a'),
        url = URL.createObjectURL(new Blob([copy], { type: 'application/pdf' }));
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setReconciliationReportStatus(`${filename} saved and downloaded. SHA-256: ${stored.sha256}`);
      finishProcessing('Reconciliation Report Complete', 3, 3, filename, 'steps');
    } catch (error) {
      const reported = await showOperationalError(
        'Reconciliation report generation failed.',
        error,
        effectiveSelected,
        { fallback: 'The reconciliation report could not be generated, stored, or downloaded.' }
      );
      setReconciliationReportStatus(reported.message);
      failProcessing('Reconciliation Report Failed', reported.message);
    } finally {
      setReconciliationReportGenerating(false);
    }
  }
  return { openReconciliation, generateReconciliationReport };
}
