import type { Dispatch, SetStateAction, RefObject } from 'react';
import { type AccessMode } from '../lib/session-utils.ts';
import {
  type AuditView,
  type ScanRejection,
  type StorageHealth,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import { type LastResultsState } from '../components/LastResultsPanel.tsx';
import {
  type OperatorDirectoryEntry,
  decodeOperatorDirectoryResponse,
  type StorageVerificationResponse
} from '../infrastructure/portable-contracts.ts';
import { type ReadOnlyRecovery } from '../application/read-only-recovery.ts';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import {
  type ReconciliationIssue,
  reconcileEvidence,
  reconciliationIncludesEvidence
} from '../application/workflow-utils.ts';
import { type RestoreCandidate, type RestoreDrillResult } from '../components/RecoveryPanel.tsx';
import {
  appendAudit,
  browserSupportDirectory,
  currentActor,
  isPortableRoot,
  portableRequest,
  reportOperationalError,
  rootFor,
  systemRoots,
  trackerWindow,
  verifyBrowserAudit
} from './storage-session.ts';
import { applicationVersion, complianceRuleSetVersion } from '../lib/version.ts';
import { createAuditAnchorReceipt } from '../application/audit-anchor.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { openLauncherSession } from '../infrastructure/launcher-session-client.ts';
import { downloadJsonFile } from '../lib/file-download.ts';
import { errorDetail } from '../lib/error-utils.ts';
import {
  hashEvidenceContainer,
  refreshEvidenceLocations,
  storeComplianceReport
} from './evidence-storage.ts';
import { safeFilePart, scanPathKey, warnAuditFailure } from './system-storage.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { offlineSnapshotRecords } from '../application/offline-snapshot.ts';
import { organizationFromFolderPath } from '../application/document-renamer-utils.ts';
import {
  organizationStatusPackageRequiresPassphrase,
  organizationStatusTrustNote,
  parseOrganizationStatusPackage
} from '../application/organization-status-package.ts';
import { outlookRequest, showOperationalError } from './page-helpers.ts';
import { possibleDuplicateUserIssues } from '../application/user-match-service.ts';
import { saveLastResult, savedReconciliation } from '../application/last-results.ts';
import { createBackupRecovery } from './backup-recovery.ts';

/** What the reports, audit views, and backup recovery use from the page: its current state, setters, refs, and page operations. */
export type ReportsRecoveryContext = {
  accessMode: AccessMode;
  auditView: AuditView | null;
  effectiveSelected: string;
  failProcessing: (phase: string, detail: string) => void;
  finishProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
  lastActivity: RefObject<number>;
  mappingRestoreStarted: RefObject<boolean>;
  readOnlyRecovery: ReadOnlyRecovery | null;
  recognitionAliases: RecognitionAlias[];
  reconciliationError: string;
  reconciliationIssues: ReconciliationIssue[];
  reconciliationLoading: boolean;
  recordVerificationRecovery: (systemId: string, result: StorageVerificationResponse) => void;
  restoreCandidates: RestoreCandidate[];
  sessionId: string;
  setAccessMode: Dispatch<SetStateAction<AccessMode>>;
  setAuditError: Dispatch<SetStateAction<string>>;
  setAuditLoading: Dispatch<SetStateAction<boolean>>;
  setAuditView: Dispatch<SetStateAction<AuditView | null>>;
  setFolderNames: Dispatch<SetStateAction<Record<string, string>>>;
  setLastResults: Dispatch<SetStateAction<LastResultsState | null>>;
  setModal: (modal: 'audit' | 'operators' | 'reconciliation' | 'restore' | null) => void;
  setOperatorDirectory: Dispatch<SetStateAction<OperatorDirectoryEntry[]>>;
  setOperatorDirectoryError: Dispatch<SetStateAction<string>>;
  setOperatorDirectoryLoading: Dispatch<SetStateAction<boolean>>;
  setReadOnlyRecovery: Dispatch<SetStateAction<ReadOnlyRecovery | null>>;
  setRecognitionAliases: Dispatch<SetStateAction<RecognitionAlias[]>>;
  setReconciliationError: Dispatch<SetStateAction<string>>;
  setReconciliationIssues: Dispatch<SetStateAction<ReconciliationIssue[]>>;
  setReconciliationLoading: Dispatch<SetStateAction<boolean>>;
  setReconciliationReportGenerating: Dispatch<SetStateAction<boolean>>;
  setReconciliationReportStatus: Dispatch<SetStateAction<string>>;
  setReconciliationSavedAt: Dispatch<SetStateAction<string>>;
  setRestoreCandidates: Dispatch<SetStateAction<RestoreCandidate[]>>;
  setRestoreDrill: Dispatch<SetStateAction<RestoreDrillResult | null>>;
  setRestoreDrillLoading: Dispatch<SetStateAction<boolean>>;
  setRestoreLoading: Dispatch<SetStateAction<boolean>>;
  setRestoreSaving: Dispatch<SetStateAction<boolean>>;
  setSelected: Dispatch<SetStateAction<string>>;
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: (state: 'active') => void;
  setStorageHealth: Dispatch<SetStateAction<Record<string, StorageHealth>>>;
  setSyncText: Dispatch<SetStateAction<string>>;
  setSystems: Dispatch<SetStateAction<SystemRecord[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  startProcessing: (
    title: string,
    phase: string,
    total?: number,
    unit?: string | number,
    legacyUnit?: string
  ) => void;
  storageHealth: Record<string, StorageHealth>;
  system: SystemRecord | undefined;
  systems: SystemRecord[];
  updateHealth: (systemId: string, update: Partial<StorageHealth>) => void;
  updateProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
  users: UserRecord[];
  writeSystemManifest: (
    h: StorageRoot,
    systemId: string,
    nextSystems?: SystemRecord[],
    nextUsers?: UserRecord[],
    signal?: AbortSignal,
    nextAliases?: RecognitionAlias[]
  ) => Promise<{ saved: string; backup: string; unchanged: boolean }>;
};

/**
 * Reports and recovery: reconciliation, storage verification, the audit log and its anchor, the operator directory,
 * the organization status file, backup restore, and the restore drill. The page calls this on every render, after
 * the workspace session these use, so each function sees that render's state, as it did inside the page component.
 */
export function createReportsRecovery(context: ReportsRecoveryContext) {
  const {
    auditView,
    effectiveSelected,
    failProcessing,
    finishProcessing,
    lastActivity,
    mappingRestoreStarted,
    reconciliationError,
    reconciliationIssues,
    reconciliationLoading,
    setAccessMode,
    setAuditError,
    setAuditLoading,
    setAuditView,
    setFolderNames,
    setLastResults,
    setModal,
    setOperatorDirectory,
    setOperatorDirectoryError,
    setOperatorDirectoryLoading,
    setRecognitionAliases,
    setReconciliationError,
    setReconciliationIssues,
    setReconciliationLoading,
    setReconciliationReportGenerating,
    setReconciliationReportStatus,
    setReconciliationSavedAt,
    setSelected,
    setSessionMessage,
    setSessionState,
    setStorageHealth,
    setSystems,
    setUsers,
    startProcessing,
    system,
    updateProcessing,
    users
  } = context;
  const { openRestore, runRestoreDrill, restoreBackup, verifyStorage } =
    createBackupRecovery(context);

  async function openOrganizationStatusFile(file: File) {
    try {
      await openLauncherSession('read-only');
      const text = await file.text(),
        requiresPassphrase = organizationStatusPackageRequiresPassphrase(text),
        entered = requiresPassphrase
          ? window.prompt(
              'This organization snapshot is encrypted. Enter the separately provided passphrase.'
            )
          : '';
      if (requiresPassphrase && entered === null) return;
      const parsed = await parseOrganizationStatusPackage(text, entered ?? ''),
        payload = parsed.payload,
        {
          systemId: offlineSystemId,
          system: offlineSystem,
          users: offlineUsers
        } = offlineSnapshotRecords(payload);
      mappingRestoreStarted.current = true;
      systemRoots().clear();
      trackerWindow().__trackerAccessMode = 'read-only';
      trackerWindow().__activeSystemId = offlineSystemId;
      lastActivity.current = Date.now();
      setAccessMode('read-only');
      setSystems([offlineSystem]);
      setUsers(offlineUsers);
      setRecognitionAliases([]);
      setSelected(offlineSystemId);
      setFolderNames({
        [offlineSystemId]: `Offline Snapshot · ${new Date(payload.generatedAtUtc).toLocaleString()}`
      });
      setStorageHealth({
        [offlineSystemId]: {
          status: 'healthy',
          message: organizationStatusTrustNote(requiresPassphrase)
        }
      });
      setSessionState('active');
      setSessionMessage('');
    } catch (error) {
      await showOperationalError(
        'Organization status file could not be opened.',
        error,
        trackerWindow().__activeSystemId,
        { audit: false, fallback: 'The file is invalid or its integrity check failed.' }
      );
    }
  }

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

  async function openAuditLog() {
    const root = rootFor(effectiveSelected);
    if (!root) {
      notify(
        'Map the selected information system folder before viewing its audit log. Details: the audit directory is unavailable without its mapping. Audit: no mapped system audit log is available.',
        'warning',
        'Audit Log Unavailable'
      );
      return;
    }
    setAuditView(null);
    setAuditError('');
    setAuditLoading(true);
    setModal('audit');
    try {
      if (isPortableRoot(root)) {
        const response = await portableRequest(root, 'audit-view');
        setAuditView((await response.json()) as AuditView);
      } else {
        const result = await verifyBrowserAudit(await browserSupportDirectory(root, 'Audit Logs'));
        setAuditView({
          healthy: true,
          entries: result.entries,
          files: result.files,
          legacyFiles: result.legacyFiles,
          firstTimestamp: result.firstTimestamp,
          lastTimestamp: result.lastTimestamp,
          headHash: result.headHash,
          recent: result.recent
        });
      }
    } catch (error) {
      const reported = await reportOperationalError(
        'Audit log verification failed.',
        error,
        effectiveSelected,
        { audit: false, fallback: 'The audit log could not be read or verified.' }
      );
      setAuditError(
        `${reported.message}\n\nThis error was not appended because an unverified audit chain must not be extended.`
      );
    } finally {
      setAuditLoading(false);
    }
  }

  async function openOperatorDirectory() {
    const root = rootFor(effectiveSelected);
    if (!root || !isPortableRoot(root)) {
      notify(
        'Map the selected information system folder in the portable Windows application before viewing its Operator Directory.',
        'warning',
        'Operator Directory Unavailable'
      );
      return;
    }
    setOperatorDirectory([]);
    setOperatorDirectoryError('');
    setOperatorDirectoryLoading(true);
    setModal('operators');
    try {
      const response = await portableRequest(root, 'operators'),
        result = await decodeJsonResponse(
          response,
          'Operator directory',
          decodeOperatorDirectoryResponse,
          5 * 1024 * 1024
        );
      setOperatorDirectory(result.operators);
    } catch (error) {
      setOperatorDirectoryError(
        (
          await reportOperationalError(
            'Operator Directory verification failed.',
            error,
            effectiveSelected,
            { audit: false, fallback: 'The verified operator list could not be read.' }
          )
        ).message
      );
    } finally {
      setOperatorDirectoryLoading(false);
    }
  }

  async function downloadAuditAnchor() {
    if (!auditView || !system) return;
    try {
      const receipt = await createAuditAnchorReceipt({
        operator: currentActor(),
        applicationVersion,
        ruleSetVersion: complianceRuleSetVersion,
        system: { id: system.id, name: system.name },
        audit: {
          entries: auditView.entries,
          files: auditView.files,
          firstTimestamp: auditView.firstTimestamp,
          lastTimestamp: auditView.lastTimestamp,
          headHash: auditView.headHash
        }
      });
      downloadJsonFile(
        `${safeFilePart(system.name)}_Audit_Anchor_${receipt.record.generatedAtUtc.slice(0, 10).replaceAll('-', '')}.json`,
        receipt
      );
      warnAuditFailure(
        await appendAudit(
          `EXPORT INDEPENDENT AUDIT RECEIPT: entries ${receipt.record.audit.entries}; chain head ${receipt.record.audit.headHash}; receipt SHA-256 ${receipt.recordSha256}`,
          system.id
        )
      );
    } catch (error) {
      await showOperationalError('Independent audit receipt generation failed.', error, system.id, {
        fallback: 'The independent audit receipt could not be generated.'
      });
    }
  }

  return {
    openOrganizationStatusFile,
    openReconciliation,
    generateReconciliationReport,
    openRestore,
    runRestoreDrill,
    restoreBackup,
    verifyStorage,
    openAuditLog,
    openOperatorDirectory,
    downloadAuditAnchor
  };
}
