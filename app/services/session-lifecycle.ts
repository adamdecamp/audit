import type { Dispatch, RefObject, SetStateAction } from 'react';
import { type StorageHealth, type StorageRoot } from '../application/tracker-workflow-types.ts';
import { type SessionChangeSummary } from '../components/SessionChangeIndicator.tsx';
import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import {
  launcherHeaders,
  launcherPost,
  startLauncherProtectedOperation
} from '../infrastructure/launcher-session-client.ts';
import {
  type PublishResponse,
  type StorageVerificationResponse as StorageVerificationResult
} from '../infrastructure/portable-contracts.ts';
import {
  PortableStorageBusyError,
  SessionLeaseLostError,
  portableFetch
} from '../lib/portable-request-utils.ts';
import { type AccessMode } from '../lib/session-utils.ts';
import { showOperationalError } from './page-helpers.ts';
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
import {
  readManifestAfterStorageSettles,
  releaseLease,
  verifyMappedStorageHealth,
  warnAuditFailure
} from './system-storage.ts';

type SessionState = 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';

/** What the session lifecycle uses from the page: its current state, setters, refs, and page operations. */
export type SessionLifecycleContext = {
  accessMode: AccessMode;
  activateReadOnlyRecovery: (
    systemId: string,
    context: string,
    error: unknown,
    message: string,
    healthMessage: string
  ) => Promise<void>;
  applyVerifiedSystemManifest: (systemId: string, value: unknown) => Promise<unknown>;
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
  publishForShutdown: (
    root: StorageRoot,
    systemId: string
  ) => Promise<{ performed: boolean; result: PublishResponse }>;
  publishSystemWorkspace: (
    h: StorageRoot,
    systemId: string,
    nextSystems?: SystemRecord[],
    nextUsers?: UserRecord[],
    signal?: AbortSignal,
    onPhase?: (
      phase: string,
      detail?: string,
      processed?: number,
      total?: number,
      unit?: string
    ) => void
  ) => Promise<PublishResponse>;
  recordVerificationRecovery: (systemId: string, result: StorageVerificationResult) => void;
  releaseLeaseForShutdown: (root: StorageRoot) => ReturnType<typeof releaseLease>;
  runQueuedEvidenceMoves: (
    root: StorageRoot,
    systemId: string,
    progress?: (done: number, total: number, label: string) => void
  ) => Promise<{ systems: SystemRecord[]; users: UserRecord[]; warnings: string[] }>;
  sessionId: string;
  sessionState: SessionState;
  setModal: (modal: null) => void;
  setSessionChangeSummary: Dispatch<SetStateAction<SessionChangeSummary>>;
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: Dispatch<SetStateAction<SessionState>>;
  shutdownStarted: RefObject<boolean>;
  startProcessing: (
    title: string,
    phase: string,
    total?: number,
    unit?: string | number,
    legacyUnit?: string
  ) => void;
  syncAbort: RefObject<AbortController | null>;
  syncInProgress: RefObject<boolean>;
  updateHealth: (systemId: string, update: Partial<StorageHealth>) => void;
  updateProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
};

/**
 * The operator session: Commit Session, Log Off, ending a blocked session, and reconnecting. The page calls this on
 * every render, so each function sees that render's state, as it did when these were declared inside the page
 * component.
 */
export function createSessionLifecycle(context: SessionLifecycleContext) {
  const {
    accessMode,
    activateReadOnlyRecovery,
    applyVerifiedSystemManifest,
    effectiveSelected,
    failProcessing,
    finishProcessing,
    lastActivity,
    publishForShutdown,
    publishSystemWorkspace,
    recordVerificationRecovery,
    releaseLeaseForShutdown,
    runQueuedEvidenceMoves,
    sessionId,
    sessionState,
    setModal,
    setSessionChangeSummary,
    setSessionMessage,
    setSessionState,
    shutdownStarted,
    startProcessing,
    syncAbort,
    syncInProgress,
    updateHealth,
    updateProcessing
  } = context;
  async function openLocalWorkspace() {
    const root = rootFor(effectiveSelected);
    if (!root || !isPortableRoot(root)) return;
    try {
      await portableRequest(root, 'workspace-open', { method: 'POST' });
    } catch (error) {
      await showOperationalError('Local workspace could not be opened.', error, effectiveSelected, {
        fallback: 'The local staging workspace could not be opened in File Explorer.'
      });
    }
  }
  async function commitSession() {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root || sessionState !== 'active' || accessMode !== 'full') return;
    if (syncInProgress.current) return;
    syncInProgress.current = true;
    lastActivity.current = Date.now();
    let finishLauncherOperation: (() => void) | undefined;
    setSessionChangeSummary(current => ({
      ...current,
      state: 'committing',
      message: 'Publishing protected local changes and verifying the shared result…'
    }));
    startProcessing('Commit Session', 'Checking Local Changes', 0, 1, 'checks');
    try {
      finishLauncherOperation = await startLauncherProtectedOperation();
      const queued = await runQueuedEvidenceMoves(root, systemId, (done, total, label) =>
        updateProcessing('Moving Files Recorded by Changes', done, total, label, 'requests')
      );
      const result = await publishSystemWorkspace(
          root,
          systemId,
          queued.systems,
          queued.users,
          undefined,
          (phase, detail, processed = 0, total, unit) =>
            updateProcessing(
              phase,
              processed,
              total,
              detail,
              unit ?? (phase === 'Checking Local Changes' ? 'checks' : 'files')
            )
        ),
        details = [...queued.warnings, ...(result.completionErrors ?? [])].slice(0, 3).join(' | ');
      if (!result.noChanges)
        warnAuditFailure(
          await appendAudit(
            `COMMIT LOCAL WORKSPACE: ${result.evidenceFastPath ? 'database-only change; no evidence processing required' : `published ${result.publishedFiles ?? 0} verified evidence files; moved ${result.completedFiles ?? 0} local copies to the organization Complete folder`}; ${result.completionErrors?.length ?? 0} publication warnings${details ? `; ${details}` : ''}`,
            systemId
          )
        );
      const warningCount = queued.warnings.length + (result.completionErrors?.length ?? 0),
        warning = warningCount
          ? ` ${warningCount} warning${warningCount === 1 ? ' needs' : 's need'} review: ${details}`
          : '';
      if (result.noChanges) {
        setSessionChangeSummary({
          state: 'clean',
          databaseChangePending: false,
          pendingEvidenceCount: 0,
          lastCommittedAt: result.saved
        });
        finishProcessing(
          'No Pending Changes',
          1,
          1,
          'The constant-time local status record found no database, evidence, or recovery changes. The shared drive was not opened and nothing was rewritten, compressed, or verified.',
          'checks'
        );
        return;
      }
      setSessionChangeSummary({
        state: 'clean',
        databaseChangePending: false,
        pendingEvidenceCount: 0,
        lastCommittedAt: result.saved
      });
      finishProcessing(
        'Session Commit Complete',
        result.evidenceFastPath ? 1 : (result.publishedFiles ?? 0),
        result.evidenceFastPath ? 1 : (result.publishedFiles ?? 0),
        result.evidenceFastPath
          ? `Database changes were published. Evidence was unchanged, so no evidence processing ran.${warning}`
          : `The shared master database and evidence are current.${warning}`,
        result.evidenceFastPath ? 'changes' : 'files'
      );
    } catch (error) {
      const reported = await showOperationalError('Session commit failed.', error, systemId, {
        fallback: 'The local workspace remains intact and can be retried.'
      });
      setSessionChangeSummary({ state: 'attention', message: reported.detail });
      failProcessing('Session Commit Failed', reported.message);
    } finally {
      finishLauncherOperation?.();
      syncInProgress.current = false;
      lastActivity.current = Date.now();
    }
  }
  async function logOff() {
    const systemId = trackerWindow().__activeSystemId,
      root = rootFor(systemId);
    /* with no folder mapped there is nothing to publish or release, so Log Off just closes the app */ if (
      sessionState !== 'active' &&
      sessionState !== 'unmapped'
    )
      return;
    shutdownStarted.current = true;
    syncAbort.current?.abort();
    if (trackerWindow().__portableHost) {
      const request = await portableFetch(
        fetch,
        '/api/logoff',
        'operator logoff',
        {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: launcherHeaders()
        },
        false,
        0,
        10000
      );
      if (!request.ok) {
        shutdownStarted.current = false;
        setSessionMessage('The Windows launcher did not accept the logoff request.');
        setSessionState('blocked');
        return;
      }
      setSessionMessage(
        'Logoff started. You may close this window; A.U.D.I.T. will finish publishing in the system tray.'
      );
      setSessionState('logged-off');
      setModal(null);
    }
    let finalPublicationComplete = true;
    try {
      if (root && systemId) {
        if (accessMode === 'read-only')
          warnAuditFailure(await appendAudit('READ-ONLY SESSION END: operator logoff', systemId));
        else {
          const publication = await publishForShutdown(root, systemId);
          warnAuditFailure(
            await appendAudit(
              publication.performed
                ? 'FULL ACCESS OPERATOR LOG OFF: local workspace published, final shared backup completed, and shared-folder lock released'
                : 'FULL ACCESS OPERATOR LOG OFF: protected local status confirmed no pending database, evidence, or recovery changes; shared-folder lock released',
              systemId
            )
          );
          await releaseLeaseForShutdown(root);
        }
      }
    } catch (error) {
      finalPublicationComplete = false;
      void reportOperationalError(
        'Operator logoff publication failed; protected local recovery state was retained.',
        error,
        systemId
      );
      if (accessMode === 'full') await launcherPost('/api/backup-failed', true);
    } finally {
      setSessionMessage(
        trackerWindow().__portableHost
          ? finalPublicationComplete
            ? 'Logoff is complete and the application is closing.'
            : 'Background publication was not confirmed. Recovery data remains protected.'
          : `You are logged off. The ${accessMode === 'read-only' ? 'Read-Only' : 'Full Access'} session has ended.`
      );
      setSessionState('logged-off');
      setModal(null);
      await launcherPost('/api/shutdown-ready', true);
    }
  }
  async function endBlockedSession() {
    const systemId = trackerWindow().__activeSystemId,
      root = rootFor(systemId);
    shutdownStarted.current = true;
    syncAbort.current?.abort();
    if (systemId)
      void reportOperationalError(
        'Operator ended a blocked session without publishing additional changes.',
        new Error(
          'The protected local recovery workspace was retained so the next Full Access session can resume safely.'
        ),
        systemId,
        { audit: false }
      );
    if (root && accessMode === 'full')
      try {
        await releaseLeaseForShutdown(root);
      } catch {
        /* The short lease expiry remains the recovery fallback. */
      }
    if (accessMode === 'full') await launcherPost('/api/backup-failed', true);
    if (trackerWindow().__portableHost) await launcherPost('/api/logoff', true);
    setSessionMessage(
      trackerWindow().__portableHost
        ? 'The blocked session is closing. Protected local recovery data was retained.'
        : 'The blocked session ended without publishing additional changes.'
    );
    setSessionState('logged-off');
    setModal(null);
    await launcherPost('/api/shutdown-ready', true);
  }
  async function reconnect() {
    const systemId = trackerWindow().__activeSystemId,
      root = rootFor(systemId);
    if (!systemId || !root) {
      setSessionState('unmapped');
      return;
    }
    try {
      if (accessMode === 'full') {
        const lease = await acquireLease(root, sessionId);
        if (!lease.acquired) throw new SessionLeaseLostError(leaseHolderMessage(lease));
        try {
          updateHealth(systemId, {
            status: 'checking',
            message: 'Running required startup integrity verification…'
          });
          const verification = await verifyMappedStorageHealth(root, systemId, true, true);
          if (verification.manifest)
            await applyVerifiedSystemManifest(systemId, verification.manifest);
          recordVerificationRecovery(systemId, verification);
          updateHealth(systemId, {
            status: 'healthy',
            lastSaved: verification.saved,
            lastBackup: verification.backup,
            message: `Startup health verified the live database checksum, ${verification.filename}, and ${verification.auditEntries} audit entries without a duplicate database read.${verification.backupRecoveryWarning ? ` ${verification.backupRecoveryWarning}` : ''}`
          });
        } catch (error) {
          await releaseLease(root, sessionId);
          const reported = await reportOperationalError(
            'Reconnection storage verification failed.',
            error,
            systemId,
            { audit: false }
          );
          await activateReadOnlyRecovery(
            systemId,
            'Reconnection storage verification failed.',
            error,
            `Full Access was not reopened because startup integrity verification failed. Read-Only Access remains available. ${reported.message}`,
            reported.detail
          );
          return;
        }
      } else {
        const shared = await readManifestAfterStorageSettles(root);
        if (shared) await applyVerifiedSystemManifest(systemId, shared);
      }
      lastActivity.current = Date.now();
      setSessionState('active');
      setSessionMessage('');
      warnAuditFailure(
        await appendAudit(
          `${accessMode === 'read-only' ? 'READ-ONLY' : 'FULL ACCESS'} SESSION RECONNECTED`,
          systemId
        )
      );
    } catch (error) {
      const reported = await reportOperationalError(
        'Session reconnection failed.',
        error,
        systemId,
        { audit: false }
      );
      setSessionMessage(
        error instanceof PortableStorageBusyError
          ? 'The previous verified storage operation is still finishing. Wait briefly, then select Try to Reconnect again.'
          : reported.message
      );
      setSessionState('blocked');
    }
  }
  return { openLocalWorkspace, commitSession, logOff, endBlockedSession, reconnect };
}
