import { laterTimestamp } from '../lib/session-utils.ts';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import { type RestoreCandidate, type RestoreDrillResult } from '../components/RecoveryPanel.tsx';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import {
  acquireLease,
  appendAudit,
  isPortableRoot,
  leaseHolderMessage,
  portableRequest,
  reportOperationalError,
  rootFor,
  trackerWindow
} from './storage-session.ts';
import { decodeTrackerManifest, stripDemoData } from '../application/manifest-service.ts';
import {
  downgradeLauncherSession,
  upgradeLauncherSession
} from '../infrastructure/launcher-session-client.ts';
import {
  listRestoreCandidates,
  readVerifiedBackup,
  releaseLease,
  verifyMappedStorageHealth,
  warnAuditFailure
} from './system-storage.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { showOperationalError } from './page-helpers.ts';
import type { ReportsRecoveryContext } from './reports-recovery.ts';

/**
 * Listing backups, running a restore drill, restoring a backup, and verifying mapped storage, for the page's reports
 * and recovery tools. createReportsRecovery builds it on each render with the same context.
 */
export function createBackupRecovery(context: ReportsRecoveryContext) {
  const {
    accessMode,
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
    setModal,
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
        setRestoreCandidates((await response.json()) as RestoreCandidate[]);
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
        result = (await response.json()) as RestoreDrillResult;
      } else {
        const verified = await readVerifiedBackup(root, filename, systemId),
          roundTrip = decodeTrackerManifest(JSON.parse(JSON.stringify(verified.data)));
        if (!roundTrip || roundTrip.systems.length !== 1 || roundTrip.systems[0].id !== systemId)
          throw new Error('The backup records could not be reconstructed in memory.');
        result = {
          healthy: true,
          filename,
          created: verified.created,
          systemName: roundTrip.systems[0].name,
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
        if (!normalized || normalized.systems.length !== 1 || normalized.systems[0].id !== systemId)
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

  return { openRestore, runRestoreDrill, restoreBackup, verifyStorage };
}
