import type { Dispatch, SetStateAction } from 'react';
import { createAuditAnchorReceipt } from '../application/audit-anchor.ts';
import { decodeTrackerManifest, stripDemoData } from '../application/manifest-service.ts';
import { type ReadOnlyRecovery } from '../application/read-only-recovery.ts';
import { type AuditView } from '../application/tracker-workflow-types.ts';
import { notify } from '../lib/notifications.ts';
import type { RestoreCandidate, RestoreDrillResult } from '../components/RecoveryPanel.tsx';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import {
  downgradeLauncherSession,
  upgradeLauncherSession
} from '../infrastructure/launcher-session-client.ts';
import {
  decodeBackupList,
  decodeRestoreDrillResponse,
  decodeOperatorDirectoryResponse,
  type OperatorDirectoryEntry
} from '../infrastructure/portable-contracts.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { downloadJsonFile } from '../lib/file-download.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import { laterTimestamp } from '../lib/session-utils.ts';
import { applicationVersion, complianceRuleSetVersion } from '../lib/version.ts';
import { showOperationalError } from './page-helpers.ts';
import {
  acquireLease,
  appendAudit,
  browserSupportDirectory,
  currentActor,
  isPortableRoot,
  leaseHolderMessage,
  portableRequest,
  reportOperationalError,
  rootFor,
  trackerWindow,
  verifyBrowserAudit
} from './storage-session.ts';
import {
  listRestoreCandidates,
  readVerifiedBackup,
  releaseLease,
  safeFilePart,
  verifyMappedStorageHealth,
  warnAuditFailure
} from './system-storage.ts';
import { type PageContext } from './page-context.ts';

/**
 * What the storage maintenance tools use from the page: its current state, setters, refs, and page operations.
 */
export type StorageMaintenanceContext = Pick<
  PageContext,
  | 'accessMode'
  | 'effectiveSelected'
  | 'failProcessing'
  | 'finishProcessing'
  | 'lastActivity'
  | 'recognitionAliases'
  | 'recordVerificationRecovery'
  | 'sessionId'
  | 'setAccessMode'
  | 'setReadOnlyRecovery'
  | 'setRecognitionAliases'
  | 'setSelected'
  | 'setSessionMessage'
  | 'setSystems'
  | 'setUsers'
  | 'startProcessing'
  | 'storageHealth'
  | 'systems'
  | 'updateHealth'
  | 'updateProcessing'
  | 'users'
  | 'writeSystemManifest'
> & {
  auditView: AuditView | null;
  readOnlyRecovery: ReadOnlyRecovery | null;
  restoreCandidates: RestoreCandidate[];
  setAuditError: Dispatch<SetStateAction<string>>;
  setAuditLoading: Dispatch<SetStateAction<boolean>>;
  setAuditView: Dispatch<SetStateAction<AuditView | null>>;
  setModal: (modal: 'restore' | 'audit' | 'operators' | null) => void;
  setOperatorDirectory: Dispatch<SetStateAction<OperatorDirectoryEntry[]>>;
  setOperatorDirectoryError: Dispatch<SetStateAction<string>>;
  setOperatorDirectoryLoading: Dispatch<SetStateAction<boolean>>;
  setRestoreCandidates: Dispatch<SetStateAction<RestoreCandidate[]>>;
  setRestoreDrill: Dispatch<SetStateAction<RestoreDrillResult | null>>;
  setRestoreDrillLoading: Dispatch<SetStateAction<boolean>>;
  setRestoreLoading: Dispatch<SetStateAction<boolean>>;
  setRestoreSaving: Dispatch<SetStateAction<boolean>>;
  setSessionState: (state: 'active') => void;
  setSyncText: Dispatch<SetStateAction<string>>;
  system: SystemRecord | undefined;
};

/**
 * Backup restore, the non-destructive restore drill, storage verification, the audit log, the Operator Directory,
 * and the independent audit receipt. The page calls this on every render, so each function sees that render's
 * state, as it did when these were declared inside the page component.
 */
export function createStorageMaintenanceSession(context: StorageMaintenanceContext) {
  const {
    accessMode,
    auditView,
    effectiveSelected,
    failProcessing,
    finishProcessing,
    lastActivity,
    readOnlyRecovery,
    recognitionAliases,
    recordVerificationRecovery,
    restoreCandidates,
    sessionId,
    setAccessMode,
    setAuditError,
    setAuditLoading,
    setAuditView,
    setModal,
    setOperatorDirectory,
    setOperatorDirectoryError,
    setOperatorDirectoryLoading,
    setReadOnlyRecovery,
    setRecognitionAliases,
    setRestoreCandidates,
    setRestoreDrill,
    setRestoreDrillLoading,
    setRestoreLoading,
    setRestoreSaving,
    setSelected,
    setSessionMessage,
    setSessionState,
    setSyncText,
    setSystems,
    setUsers,
    startProcessing,
    storageHealth,
    system,
    systems,
    updateHealth,
    updateProcessing,
    users,
    writeSystemManifest
  } = context;
  async function openRestore() {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) {
      notify(
        'Map the selected information system folder before restoring a backup. Details: the backup folder is unavailable without its mapping. Audit: no mapped system audit log is available.',
        'warning',
        'Restore Unavailable'
      );
      return;
    }
    setRestoreCandidates([]);
    setRestoreDrill(null);
    setRestoreLoading(true);
    setModal('restore');
    try {
      if (isPortableRoot(root)) {
        const response = await portableRequest(
          root,
          `backups?logical=${encodeURIComponent(systemId)}`
        );
        setRestoreCandidates(
          await decodeJsonResponse(response, 'Backup listing', decodeBackupList)
        );
      } else setRestoreCandidates(await listRestoreCandidates(root, systemId));
    } catch (error) {
      await showOperationalError('Backup listing failed.', error, systemId, {
        fallback: 'Unable to read the backup folder.'
      });
      setModal(null);
    } finally {
      setRestoreLoading(false);
    }
  }
  async function runRestoreDrill(filename: string) {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) return;
    setRestoreDrill(null);
    setRestoreDrillLoading(true);
    try {
      let result: RestoreDrillResult;
      if (isPortableRoot(root)) {
        const response = await portableRequest(
          root,
          `restore-drill?logical=${encodeURIComponent(systemId)}&file=${encodeURIComponent(filename)}`,
          { method: 'POST' }
        );
        result = await decodeJsonResponse(response, 'Restore drill', decodeRestoreDrillResponse);
      } else {
        const verified = await readVerifiedBackup(root, filename, systemId),
          roundTrip = decodeTrackerManifest(JSON.parse(JSON.stringify(verified.data))),
          roundTripSystem = roundTrip?.systems.length === 1 ? roundTrip.systems[0] : undefined;
        if (!roundTrip || !roundTripSystem || roundTripSystem.id !== systemId)
          throw new Error('The backup records could not be reconstructed in memory.');
        result = {
          healthy: true,
          filename,
          created: verified.created,
          systemName: roundTripSystem.name,
          userCount: roundTrip.users.length,
          contentHash: verified.contentHash,
          testedAtUtc: new Date().toISOString(),
          nonDestructive: true
        };
      }
      setRestoreDrill(result);
      warnAuditFailure(
        await appendAudit(
          `NON-DESTRUCTIVE RESTORE DRILL: verified and reconstructed ${filename} in memory; ${result.userCount} users; no live records changed`,
          systemId
        )
      );
    } catch (error) {
      await showOperationalError('Non-destructive restore drill failed.', error, systemId, {
        fallback: 'The selected snapshot could not be reconstructed without modifying live records.'
      });
    } finally {
      setRestoreDrillLoading(false);
    }
  }
  async function restoreBackup(filename: string) {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) return;
    const recovering = accessMode === 'read-only' && readOnlyRecovery?.systemId === systemId;
    let recoveryLease = false;
    setRestoreSaving(true);
    startProcessing('Restore Backup', 'Verifying Selected Snapshot', 4, 'steps');
    try {
      if (recovering) {
        if (!isPortableRoot(root))
          throw new Error(
            'Guided Read-Only backup recovery requires the portable Windows launcher.'
          );
        updateProcessing('Acquiring Exclusive Recovery Session', 1, 4, filename, 'steps');
        await upgradeLauncherSession();
        trackerWindow().__trackerAccessMode = 'full';
        const lease = await acquireLease(root, sessionId);
        if (!lease.acquired) throw new SessionLeaseLostError(leaseHolderMessage(lease));
        recoveryLease = true;
      }
      let created =
          restoreCandidates.find(item => item.filename === filename)?.created ??
          new Date().toISOString(),
        data: {
          systems: SystemRecord[];
          users: UserRecord[];
          recognitionAliases: RecognitionAlias[];
        };
      if (isPortableRoot(root)) {
        const response = await portableRequest(
            root,
            `restore?logical=${encodeURIComponent(systemId)}&file=${encodeURIComponent(filename)}`,
            { method: 'POST' }
          ),
          normalized = decodeTrackerManifest(await response.json());
        if (
          !normalized ||
          normalized.systems.length !== 1 ||
          normalized.systems[0]?.id !== systemId
        )
          throw new Error('The restored database is invalid.');
        data = stripDemoData(normalized);
      } else {
        const verified = await readVerifiedBackup(root, filename, systemId);
        updateProcessing('Backing Up Current Database', 1, 4, filename, 'steps');
        await writeSystemManifest(root, systemId, systems, users);
        created = verified.created;
        data = verified.data;
      }
      updateProcessing(
        'Writing Restored Database and Backup',
        2,
        4,
        `${data.users.length} user records`,
        'steps'
      );
      const restoredSystems = [...systems.filter(item => item.id !== systemId), ...data.systems],
        restoredUsers = [...users.filter(item => item.systemId !== systemId), ...data.users],
        restoredAliases = [
          ...recognitionAliases.filter(item => item.systemId !== systemId),
          ...data.recognitionAliases
        ];
      await writeSystemManifest(
        root,
        systemId,
        restoredSystems,
        restoredUsers,
        undefined,
        restoredAliases
      );
      if (recovering) {
        updateProcessing('Verifying Restored Database And Audit Chain', 3, 4, filename, 'steps');
        const verification = await verifyMappedStorageHealth(root, systemId, true);
        recordVerificationRecovery(systemId, verification);
        setAccessMode('full');
        setReadOnlyRecovery(null);
        lastActivity.current = Date.now();
        setSessionState('active');
        setSessionMessage(
          'Full Access recovered from a verified backup under the exclusive editor lease.'
        );
        updateHealth(systemId, {
          status: 'healthy',
          lastSaved: verification.saved,
          lastBackup: verification.backup,
          message: 'The restored database, backup snapshot, and audit chain passed verification.'
        });
      }
      setSystems(restoredSystems);
      setUsers(restoredUsers);
      setRecognitionAliases(restoredAliases);
      setSelected(systemId);
      warnAuditFailure(
        await appendAudit(
          `RESTORE BACKUP: ${filename}; snapshot ${created}; restored ${data.users.length} users${recovering ? '; guided Read-Only recovery completed' : ''}`,
          systemId
        )
      );
      setModal(null);
      setSyncText('Backup Restored');
      setTimeout(() => setSyncText('Sync'), 2500);
      finishProcessing(
        'Restore Complete',
        4,
        4,
        `${data.users.length} user records restored.`,
        'steps'
      );
      notify(
        `Restored the backup from ${new Date(created).toLocaleString()}: ${data.users.length} user record${data.users.length === 1 ? '' : 's'}. The records it replaced were backed up first and can be restored from Restore Backup.`,
        'success',
        'Backup Restored'
      );
    } catch (error) {
      if (recovering) {
        if (recoveryLease) await releaseLease(root, sessionId).catch(() => undefined);
        await downgradeLauncherSession().catch(() => undefined);
        trackerWindow().__trackerAccessMode = 'read-only';
        setAccessMode('read-only');
        setSessionState('active');
      }
      const reported = await showOperationalError('Backup restoration failed.', error, systemId);
      updateHealth(systemId, { status: 'error', message: reported.detail });
      failProcessing('Restore Failed', reported.message);
    } finally {
      setRestoreSaving(false);
    }
  }
  async function verifyStorage() {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) return;
    updateHealth(systemId, {
      status: 'checking',
      message: 'Verifying live database checksum, backup, and audit chain…'
    });
    startProcessing(
      'Storage Verification',
      'Verifying Live Database, Backup, and Audit Chain',
      3,
      'checks'
    );
    try {
      const result = await verifyMappedStorageHealth(root, systemId, true),
        detail = `Verified live database SHA-256 ${result.manifestSha256.slice(0, 12)}…, ${result.filename}, and ${result.auditEntries} audit entries${result.checksumInitialized ? '; established the legacy checksum baseline' : ''}${result.backupRecoveryWarning ? `; ${result.backupRecoveryWarning}` : ''}`;
      recordVerificationRecovery(systemId, result);
      updateProcessing('Recording Verification Result', 2, 3, detail, 'checks');
      updateHealth(systemId, {
        status: 'healthy',
        lastSaved: laterTimestamp(storageHealth[systemId]?.lastSaved, result.saved),
        lastBackup: result.backup,
        message: detail
      });
      warnAuditFailure(
        await appendAudit(
          `VERIFY STORAGE: live database SHA-256 ${result.manifestSha256}, newest valid backup snapshot, and audit hash chain passed integrity checks`,
          systemId
        )
      );
      finishProcessing('Storage Verification Complete', 3, 3, detail, 'checks');
    } catch (error) {
      const reported = await reportOperationalError(
        'Storage verification failed.',
        error,
        systemId,
        { audit: false }
      );
      updateHealth(systemId, { status: 'error', message: reported.detail });
      failProcessing(
        'Storage Verification Failed',
        `${reported.message}\n\nThis error was not appended to the audit chain because storage or its audit chain could not be verified; it was written to the daily text error report when that folder remained writable.`
      );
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
        // Not yet decoded: the timestamps are null for an empty log and `recent` holds raw audit log entries;
        // a decoder needs checking on Windows first.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- see above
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
    openRestore,
    runRestoreDrill,
    restoreBackup,
    verifyStorage,
    openAuditLog,
    openOperatorDirectory,
    downloadAuditAnchor
  };
}
