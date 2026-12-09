import type { Dispatch, SetStateAction, RefObject } from 'react';
import { type AccessMode } from '../lib/session-utils.ts';
import {
  type LastLogonRecord,
  type LegacyWorkspaceRecoveryStatus,
  type PublishResponse
} from '../infrastructure/portable-contracts.ts';
import { type StorageHealth } from '../application/tracker-workflow-types.ts';
import { PortableStorageBusyError, SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import { type ReadOnlyRecovery } from '../application/read-only-recovery.ts';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import { SaveGenerations } from '../application/sync-review-guard.ts';
import { type SessionChangeSummary } from '../components/SessionChangeIndicator.tsx';
import {
  SystemCommitPayloadCache,
  type SystemCommitState
} from '../application/system-commit-service.ts';
import {
  acquireLease,
  appendAudit,
  leaseHolderMessage,
  reportOperationalError,
  rootFor,
  trackerWindow
} from './storage-session.ts';
import {
  downgradeLauncherSession,
  openLauncherSession,
  startLauncherProtectedOperation,
  upgradeLauncherSession
} from '../infrastructure/launcher-session-client.ts';
import {
  readManifestAfterStorageSettles,
  releaseLease,
  verifyMappedStorageHealth,
  warnAuditFailure
} from './system-storage.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { showOperationalError } from './page-helpers.ts';
import { createWorkspaceRecovery } from './workspace-recovery.ts';
import { createWorkspacePublication } from './workspace-publication.ts';
import { createWorkspaceShutdown } from './workspace-shutdown.ts';
import { createWorkspaceFolderMapping } from './workspace-map-folder.ts';

/** What the workspace and session lifecycle uses from the page: its current state, setters, refs, and page operations. */
export type WorkspaceSessionContext = {
  accessMode: AccessMode;
  committedStateHashes: RefObject<Map<string, string>>;
  effectiveSelected: string;
  failProcessing: (phase: string, detail: string) => void;
  finishProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
  idleDisconnectPending: RefObject<boolean>;
  lastActivity: RefObject<number>;
  legacyRecovery: {
    storageId: string;
    logicalSystemId: string;
    status: LegacyWorkspaceRecoveryStatus;
  } | null;
  presentLastLogon: (
    record: LastLogonRecord | undefined,
    systemId: string,
    availableSystems?: { id: string; name: string }[]
  ) => void;
  publicationBySystem: RefObject<
    Map<string, { stateHash: string; promise: Promise<PublishResponse> }>
  >;
  recognitionAliases: RecognitionAlias[];
  saveGenerations: SaveGenerations;
  sessionId: string;
  sessionState: 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';
  setAccessMode: Dispatch<SetStateAction<AccessMode>>;
  setFolderNames: Dispatch<SetStateAction<Record<string, string>>>;
  setLegacyRecovery: Dispatch<
    SetStateAction<{
      storageId: string;
      logicalSystemId: string;
      status: LegacyWorkspaceRecoveryStatus;
    } | null>
  >;
  setModal: (modal: null) => void;
  setReadOnlyRecovery: Dispatch<SetStateAction<ReadOnlyRecovery | null>>;
  setRecognitionAliases: Dispatch<SetStateAction<RecognitionAlias[]>>;
  setSelected: Dispatch<SetStateAction<string>>;
  setSessionChangeSummary: Dispatch<SetStateAction<SessionChangeSummary>>;
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: Dispatch<
    SetStateAction<'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked'>
  >;
  setSystems: Dispatch<SetStateAction<SystemRecord[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  shutdownStarted: RefObject<boolean>;
  startProcessing: (
    title: string,
    phase: string,
    total?: number,
    unit?: string | number,
    legacyUnit?: string
  ) => void;
  storageHealth: Record<string, StorageHealth>;
  syncAbort: RefObject<AbortController | null>;
  syncInProgress: RefObject<boolean>;
  syncRunning: boolean;
  systemCommitState: (
    nextSystems: SystemRecord[],
    nextUsers: UserRecord[],
    systemId: string,
    nextAliases?: RecognitionAlias[]
  ) => Promise<SystemCommitState>;
  systemPayloadCache: SystemCommitPayloadCache;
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
};

/**
 * The workspace and session lifecycle: mapping a system folder, access mode, publishing and Session Commit,
 * manifests, read-only and legacy recovery, log off, reconnect, and shutdown. The page calls this on every render,
 * so each function sees that render's state, as it did when these were declared inside the page component.
 */
export function createWorkspaceSession(context: WorkspaceSessionContext) {
  const {
    accessMode,
    effectiveSelected,
    failProcessing,
    finishProcessing,
    lastActivity,
    sessionId,
    sessionState,
    setAccessMode,
    setReadOnlyRecovery,
    setSessionChangeSummary,
    setSessionMessage,
    setSessionState,
    startProcessing,
    syncInProgress,
    syncRunning,
    systems,
    updateHealth,
    updateProcessing,
    users
  } = context;
  const {
    activateReadOnlyRecovery,
    offerLegacyWorkspaceRecovery,
    completeLegacyWorkspaceRecovery,
    continueReadOnlyAfterLegacyRecovery,
    recordVerificationRecovery,
    applyVerifiedSystemManifest
  } = createWorkspaceRecovery(context);
  const { writeSystemManifest, publishSystemWorkspace, runQueuedEvidenceMoves } =
    createWorkspacePublication(context, { applyVerifiedSystemManifest });
  const { disconnectForInactivity, prepareShutdown, logOff, endBlockedSession } =
    createWorkspaceShutdown(context, { runQueuedEvidenceMoves, publishSystemWorkspace });
  const { mapFolder, openLocalWorkspace } = createWorkspaceFolderMapping(context, {
    publishSystemWorkspace,
    writeSystemManifest,
    activateReadOnlyRecovery,
    recordVerificationRecovery,
    offerLegacyWorkspaceRecovery
  });

  async function chooseAccessMode(mode: Exclude<AccessMode, 'unselected'>) {
    try {
      await openLauncherSession(mode);
      trackerWindow().__trackerAccessMode = mode;
      lastActivity.current = Date.now();
      setAccessMode(mode);
      setSessionMessage('');
    } catch (error) {
      const reported = await reportOperationalError(
        'Access mode selection failed.',
        error,
        trackerWindow().__activeSystemId,
        { audit: false, fallback: 'The launcher could not open the selected access mode.' }
      );
      setSessionMessage(reported.message);
      setSessionState('blocked');
    }
  }

  async function switchAccessMode() {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (sessionState !== 'active' || accessMode === 'unselected' || syncRunning || !root) return;
    setSessionState('starting');
    setSessionMessage(
      accessMode === 'full'
        ? 'Saving changes and switching to Read-Only Access…'
        : 'Requesting the exclusive Full Access editor session…'
    );
    if (accessMode === 'full')
      try {
        await publishSystemWorkspace(root, systemId, systems, users);
        await downgradeLauncherSession();
        trackerWindow().__trackerAccessMode = 'read-only';
        setAccessMode('read-only');
        lastActivity.current = Date.now();
        setSessionState('active');
        setSessionMessage(
          'Read-Only Access is active. Status lookup remains available; changes are blocked.'
        );
        warnAuditFailure(
          await appendAudit(
            'ACCESS MODE SWITCH: Full Access changed to Read-Only Access after verified publication and editor-lease release',
            systemId
          )
        );
        return;
      } catch (error) {
        const reported = await reportOperationalError(
          'Switch to Read-Only Access failed.',
          error,
          systemId,
          { audit: false }
        );
        setSessionMessage(reported.message);
        setSessionState('active');
        return;
      }
    try {
      await upgradeLauncherSession();
      trackerWindow().__trackerAccessMode = 'full';
      const lease = await acquireLease(root, sessionId);
      if (!lease.acquired) throw new SessionLeaseLostError(leaseHolderMessage(lease));
      try {
        const verification = await verifyMappedStorageHealth(root, systemId, true, true);
        if (verification.manifest)
          await applyVerifiedSystemManifest(systemId, verification.manifest);
        recordVerificationRecovery(systemId, verification);
        updateHealth(systemId, {
          status: 'healthy',
          lastSaved: verification.saved,
          lastBackup: verification.backup,
          message:
            'Full Access integrity verification passed and the exclusive editor lease is active.'
        });
      } catch (error) {
        if (
          await offerLegacyWorkspaceRecovery(
            error,
            root,
            systemId,
            'Switch to Full Access storage verification failed.'
          )
        )
          return;
        await releaseLease(root, sessionId).catch(() => undefined);
        throw error;
      }
      setAccessMode('full');
      setReadOnlyRecovery(null);
      lastActivity.current = Date.now();
      setSessionState('active');
      setSessionMessage('');
      warnAuditFailure(
        await appendAudit(
          'ACCESS MODE SWITCH: Read-Only Access changed to Full Access after integrity verification and exclusive editor-lease acquisition',
          systemId
        )
      );
    } catch (error) {
      // Another operator having Full Access is not a storage failure: stay in Read-Only with storage healthy, say who has it, and write no error report.
      if (error instanceof SessionLeaseLostError) {
        await downgradeLauncherSession().catch(() => undefined);
        trackerWindow().__trackerAccessMode = 'read-only';
        setAccessMode('read-only');
        lastActivity.current = Date.now();
        setSessionState('active');
        setSessionMessage('');
        updateHealth(systemId, {
          status: 'healthy',
          message: 'Read-Only access is active. Status lookup and evidence viewing are available.'
        });
        notify(
          `${error.message} Read-Only Access remains active; choose Switch to Full Access again after they log off.`,
          'info',
          'Full Access Is in Use'
        );
        return;
      }
      const reported = await reportOperationalError(
        'Switch to Full Access failed.',
        error,
        systemId,
        { audit: false }
      );
      await activateReadOnlyRecovery(
        systemId,
        'Switch to Full Access failed.',
        error,
        `Read-Only Access remains active. ${reported.message}`,
        reported.detail
      );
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

  return {
    chooseAccessMode,
    switchAccessMode,
    activateReadOnlyRecovery,
    offerLegacyWorkspaceRecovery,
    completeLegacyWorkspaceRecovery,
    continueReadOnlyAfterLegacyRecovery,
    recordVerificationRecovery,
    applyVerifiedSystemManifest,
    writeSystemManifest,
    publishSystemWorkspace,
    disconnectForInactivity,
    prepareShutdown,
    mapFolder,
    openLocalWorkspace,
    commitSession,
    logOff,
    endBlockedSession,
    reconnect
  };
}
