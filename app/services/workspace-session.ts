import type { Dispatch, SetStateAction, RefObject } from 'react';
import { type AccessMode } from '../lib/session-utils.ts';
import {
  type LastLogonRecord,
  type LegacyWorkspaceRecoveryResult,
  type LegacyWorkspaceRecoveryStatus,
  type PublishResponse,
  type StorageVerificationResponse as StorageVerificationResult,
  decodePublishResponse,
  decodeSelectedFolderResponse,
  decodeWorkspacePublicationProgress,
  decodeWorkspaceStatusResponse
} from '../infrastructure/portable-contracts.ts';
import {
  type PortableRoot,
  type StorageHealth,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import {
  PortableStorageBusyError,
  SessionLeaseLostError,
  portableFetch
} from '../lib/portable-request-utils.ts';
import { type ReadOnlyRecovery, readOnlyRecoveryFor } from '../application/read-only-recovery.ts';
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
  browserOperationalDirectory,
  browserSupportDirectory,
  currentActor,
  isPortableRoot,
  leaseHolderMessage,
  manifestChecksumFilename,
  manifestFilename,
  portableNetworkWriteTimeoutMs,
  portableRequest,
  reportOperationalError,
  requireActiveLease,
  rootFor,
  shutdownPublicationTimeoutMs,
  systemRoots,
  trackerWindow,
  waitForPortableStorageIdle
} from './storage-session.ts';
import {
  archiveAllUserEvidence,
  archiveArtifactsBatch,
  archiveEvidence,
  artifactEvidenceReference,
  refreshEvidenceLocations,
  relabelUserArtifacts,
  restoreDisabledSaarForReactivation
} from './evidence-storage.ts';
import { csvRows } from '../application/csv-utils.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { decodeTrackerManifest, stripDemoData } from '../application/manifest-service.ts';
import {
  downgradeLauncherSession,
  launcherHeaders,
  launcherPost,
  openLauncherSession,
  startLauncherProtectedOperation,
  upgradeLauncherSession
} from '../infrastructure/launcher-session-client.ts';
import { editedUserEvidenceReconciliation } from '../application/sync-user-match-application.ts';
import { emptyLastLogonRecord } from '../application/last-logon-utils.ts';
import { errorDetail, isMissingEvidenceError, oneLineText as oneLine } from '../lib/error-utils.ts';
import {
  flushPendingErrorReports,
  readLastLogon,
  readManifest,
  readManifestAfterStorageSettles,
  readManifestReadOnly,
  releaseLease,
  shutdownLeaseReleaseTimeoutMs,
  trackedBackupWrite,
  verifyMappedStorageHealth,
  warnAuditFailure,
  withStorageMutationTimeout,
  writeTextFile,
  writeVersionedBackup
} from './system-storage.ts';
import { insideArchiveTree } from '../application/document-renamer-utils.ts';
import {
  isLegacyWorkspaceRecoveryRequired,
  readLegacyWorkspaceRecovery
} from '../infrastructure/legacy-workspace-recovery.ts';
import { isSyncCancellation, throwIfSyncCancelled } from '../lib/sync-utils.ts';
import { notify } from '../components/NotificationCenter.tsx';
import {
  publicationPhaseLabel,
  publicationPollDelay
} from '../application/publication-progress.ts';
import { runPendingEvidenceMoves } from '../application/pending-evidence-commit.ts';
import { sha256Hex } from '../application/backup-utils.ts';
import { showOperationalError, uid } from './page-helpers.ts';
import { withOperationTimeout } from '../lib/operation-timeout.ts';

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
    committedStateHashes,
    effectiveSelected,
    failProcessing,
    finishProcessing,
    idleDisconnectPending,
    lastActivity,
    legacyRecovery,
    presentLastLogon,
    publicationBySystem,
    recognitionAliases,
    saveGenerations,
    sessionId,
    sessionState,
    setAccessMode,
    setFolderNames,
    setLegacyRecovery,
    setModal,
    setReadOnlyRecovery,
    setRecognitionAliases,
    setSelected,
    setSessionChangeSummary,
    setSessionMessage,
    setSessionState,
    setSystems,
    setUsers,
    shutdownStarted,
    startProcessing,
    storageHealth,
    syncAbort,
    syncInProgress,
    syncRunning,
    systemCommitState,
    systemPayloadCache,
    systems,
    updateHealth,
    updateProcessing,
    users
  } = context;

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

  function offerReadOnlyRecovery(context: string, error: unknown, systemId: string) {
    const recovery = readOnlyRecoveryFor(systemId, context, error),
      root = rootFor(systemId);
    setReadOnlyRecovery(
      root && isPortableRoot(root) ? recovery : { ...recovery, backupRestoreAvailable: false }
    );
  }

  async function activateReadOnlyRecovery(
    systemId: string,
    context: string,
    error: unknown,
    message: string,
    healthMessage: string
  ) {
    await downgradeLauncherSession().catch(() => undefined);
    trackerWindow().__trackerAccessMode = 'read-only';
    setAccessMode('read-only');
    lastActivity.current = Date.now();
    setSessionState('active');
    setSessionMessage(message);
    updateHealth(systemId, { status: 'error', message: healthMessage });
    offerReadOnlyRecovery(context, error, systemId);
  }

  async function offerLegacyWorkspaceRecovery(
    error: unknown,
    root: StorageRoot,
    logicalSystemId: string,
    context: string
  ) {
    if (!isPortableRoot(root) || !isLegacyWorkspaceRecoveryRequired(error)) return false;
    try {
      const status = await readLegacyWorkspaceRecovery(root.systemId, logicalSystemId);
      if (!status.required) return false;
      setLegacyRecovery({ storageId: root.systemId, logicalSystemId, status });
      lastActivity.current = Date.now();
      setSessionState('active');
      setSessionMessage('Full Access is paused until the legacy workspace is preserved or reset.');
      updateHealth(logicalSystemId, {
        status: 'error',
        message:
          'A stale legacy local workspace requires guided recovery before editing can continue.'
      });
      await reportOperationalError(context, error, logicalSystemId, { audit: false });
      return true;
    } catch {
      return false;
    }
  }

  async function completeLegacyWorkspaceRecovery(result: LegacyWorkspaceRecoveryResult) {
    const systemId = legacyRecovery?.logicalSystemId;
    if (!systemId) return;
    if (result.manifest) await applyVerifiedSystemManifest(systemId, result.manifest);
    recordVerificationRecovery(systemId, result);
    setLegacyRecovery(null);
    lastActivity.current = Date.now();
    setSessionState('active');
    setSessionMessage(
      `Legacy workspace recovery completed. The stale workspace and review package remain preserved locally; Full Access now uses the newest verified shared master.`
    );
    updateHealth(systemId, {
      status: 'healthy',
      lastSaved: result.saved,
      lastBackup: result.backup,
      message:
        'Legacy workspace recovery completed and the fresh protected local workspace passed integrity verification.'
    });
  }

  async function continueReadOnlyAfterLegacyRecovery() {
    const context = legacyRecovery;
    if (!context) return;
    const root = rootFor(context.logicalSystemId);
    if (root) {
      try {
        const shared = await readManifestAfterStorageSettles(root);
        if (shared) await applyVerifiedSystemManifest(context.logicalSystemId, shared);
      } catch {}
      await releaseLease(root, sessionId).catch(() => undefined);
    }
    await downgradeLauncherSession();
    trackerWindow().__trackerAccessMode = 'read-only';
    setAccessMode('read-only');
    setLegacyRecovery(null);
    lastActivity.current = Date.now();
    setSessionState('active');
    setSessionMessage(
      'The stale protected local workspace remains preserved. Read-Only Access is active; no shared data was changed.'
    );
  }

  function recordVerificationRecovery(systemId: string, result: StorageVerificationResult) {
    if (result.backupRecoveryWarning)
      void reportOperationalError(
        'Storage verification recovered from an invalid or incomplete backup snapshot.',
        new Error(result.backupRecoveryWarning),
        systemId,
        { audit: false }
      );
    if (result.workspaceRebased)
      void appendAudit(
        'CROSS-COMPUTER WORKSPACE RECONCILIATION: non-conflicting local changes were rebased onto the latest verified shared master before Full Access opened',
        systemId
      );
  }

  async function applyVerifiedSystemManifest(systemId: string, value: unknown) {
    const normalized = decodeTrackerManifest(value);
    if (!normalized || normalized.systems.length !== 1 || normalized.systems[0].id !== systemId)
      throw new Error(
        'The verified shared database is invalid or belongs to another information system.'
      );
    const clean = stripDemoData(normalized),
      stored = clean.systems[0],
      systemUsers = clean.users.filter(user => user.systemId === systemId),
      systemAliases = clean.recognitionAliases.filter(alias => alias.systemId === systemId),
      stateHash = await sha256Hex(
        JSON.stringify({ systems: [stored], users: systemUsers, recognitionAliases: systemAliases })
      );
    if (committedStateHashes.current.get(systemId) !== stateHash) saveGenerations.advance(systemId);
    committedStateHashes.current.set(systemId, stateHash);
    setSystems(current => [...current.filter(item => item.id !== systemId), stored]);
    setUsers(current => [...current.filter(user => user.systemId !== systemId), ...systemUsers]);
    setRecognitionAliases(current => [
      ...current.filter(alias => alias.systemId !== systemId),
      ...systemAliases
    ]);
    setSelected(systemId);
    return { system: stored, users: systemUsers };
  }

  function systemCommitPayload(
    nextSystems: SystemRecord[],
    nextUsers: UserRecord[],
    systemId: string,
    nextAliases = recognitionAliases
  ) {
    return systemPayloadCache.get(
      nextSystems,
      nextUsers,
      systemId,
      { hashState: sha256Hex, buildCsv: csvRows },
      nextAliases
    );
  }

  async function writeSystemManifest(
    h: StorageRoot,
    systemId: string,
    nextSystems = systems,
    nextUsers = users,
    signal?: AbortSignal,
    nextAliases = recognitionAliases
  ) {
    updateHealth(systemId, {
      status: 'saving',
      message: isPortableRoot(h)
        ? 'Saving changes to the local working database…'
        : 'Saving database, integrity checksum, and backup…'
    });
    try {
      const result = await trackedBackupWrite(
        async operationSignal => {
          throwIfSyncCancelled(operationSignal);
          await requireActiveLease(h);
          const { stateHash, database, csv } = await systemCommitPayload(
              nextSystems,
              nextUsers,
              systemId,
              nextAliases
            ),
            knownHash = committedStateHashes.current.get(systemId),
            previousSaved = storageHealth[systemId]?.lastSaved ?? new Date().toISOString(),
            previousBackup = storageHealth[systemId]?.lastBackup ?? previousSaved;
          if (knownHash === stateHash)
            return { saved: previousSaved, backup: previousBackup, unchanged: true };
          if (isPortableRoot(h)) {
            const commitResponse = await portableRequest(h, 'state-commit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ database, csv }),
                signal: operationSignal
              }),
              saved = (await commitResponse.json()) as {
                saved: string;
                backup?: string;
                unchanged?: boolean;
              },
              unchanged = !!saved.unchanged;
            committedStateHashes.current.set(systemId, stateHash);
            return {
              saved: unchanged ? previousSaved : saved.saved,
              backup: unchanged ? previousBackup : (saved.backup ?? saved.saved),
              unchanged
            };
          }
          throwIfSyncCancelled(operationSignal);
          const operational = await browserOperationalDirectory(h),
            manifestText = JSON.stringify(database, null, 2),
            f = await operational.getFileHandle(manifestFilename, { create: true }),
            w = await f.createWritable();
          try {
            await w.write(manifestText);
            throwIfSyncCancelled(operationSignal);
            await w.close();
          } catch (error) {
            await w.abort().catch(() => undefined);
            throw error;
          }
          const manifestSha256 = await sha256Hex(manifestText);
          await writeTextFile(
            operational,
            manifestChecksumFilename,
            `${manifestSha256}  ${manifestFilename}\n`
          );
          const backup = await browserSupportDirectory(h, 'backup'),
            today = new Date().toISOString().slice(0, 10),
            bf = await backup.getFileHandle(`user-tracker-${today}.csv`, { create: true }),
            bw = await bf.createWritable();
          try {
            await bw.write(csv);
            throwIfSyncCancelled(operationSignal);
            await bw.close();
          } catch (error) {
            await bw.abort().catch(() => undefined);
            throw error;
          }
          await writeVersionedBackup(backup, database);
          committedStateHashes.current.set(systemId, stateHash);
          return { saved: database.updated, backup: database.updated, unchanged: false };
        },
        signal,
        isPortableRoot(h) ? portableNetworkWriteTimeoutMs : 120000
      );
      if (!result.unchanged) saveGenerations.advance(systemId);
      updateHealth(systemId, {
        status: 'healthy',
        lastSaved: result.saved,
        lastBackup: result.backup,
        message: isPortableRoot(h)
          ? result.unchanged
            ? 'No new changes to save. Changes already saved locally are published by Commit Session or Log Off.'
            : 'Changes are saved locally; the shared master will update when the session is committed or logged off.'
          : result.unchanged
            ? 'Database is unchanged; the verified shared copy and backup remain current.'
            : 'Database, integrity checksum, and backup are current.'
      });
      return result;
    } catch (error) {
      updateHealth(systemId, {
        status: 'error',
        message:
          error instanceof Error ? error.message : 'Database, checksum, or backup write failed.'
      });
      throw error;
    }
  }

  async function monitorWorkspacePublication(
    h: PortableRoot,
    signal: AbortSignal,
    onPhase: (
      phase: string,
      detail?: string,
      processed?: number,
      total?: number,
      unit?: string
    ) => void
  ) {
    while (!signal.aborted) {
      try {
        const response = await portableRequest(h, 'workspace-progress', { signal }),
          progress = await decodeJsonResponse(
            response,
            'Workspace publication progress',
            decodeWorkspacePublicationProgress,
            64 * 1024
          );
        if (progress.active) {
          const detail = progress.filename
            ? `Latest file: ${progress.filename}`
            : progress.total
              ? `${progress.total} evidence file${progress.total === 1 ? '' : 's'} planned.`
              : 'Publishing database changes.';
          onPhase(
            publicationPhaseLabel(progress.phase),
            detail,
            progress.processed,
            progress.total,
            'files'
          );
        }
      } catch (error) {
        if (signal.aborted) return;
        console.debug('Session Commit progress update was temporarily unavailable.', error);
      }
      try {
        await publicationPollDelay(signal);
      } catch {
        return;
      }
    }
  }

  async function publishSystemWorkspace(
    h: StorageRoot,
    systemId: string,
    nextSystems = systems,
    nextUsers = users,
    signal?: AbortSignal,
    onPhase?: (
      phase: string,
      detail?: string,
      processed?: number,
      total?: number,
      unit?: string
    ) => void
  ): Promise<PublishResponse> {
    if (!isPortableRoot(h)) {
      onPhase?.('Publishing to Shared Drive', 'Saving the browser-mapped database and backup.');
      return writeSystemManifest(h, systemId, nextSystems, nextUsers, signal);
    }
    throwIfSyncCancelled(signal);
    onPhase?.('Checking Local Changes', 'Reading protected local commit metadata only.');
    const { stateHash } = await systemCommitState(nextSystems, nextUsers, systemId),
      inFlight = publicationBySystem.current.get(systemId);
    if (inFlight) {
      if (inFlight.stateHash === stateHash) return inFlight.promise;
      await inFlight.promise;
      return publishSystemWorkspace(h, systemId, nextSystems, nextUsers, signal, onPhase);
    }
    const promise = (async (): Promise<PublishResponse> => {
      throwIfSyncCancelled(signal);
      updateHealth(systemId, {
        status: 'saving',
        message: 'Checking protected local commit metadata…'
      });
      const statusResponse = await portableRequest(h, 'workspace-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ stateHash }),
          signal
        }),
        status = await decodeJsonResponse(
          statusResponse,
          'Workspace status',
          decodeWorkspaceStatusResponse,
          64 * 1024
        );
      throwIfSyncCancelled(signal);
      // Skipped only when these exact records were already saved locally, the launcher has no unpublished saves and current metadata, and no evidence work waits. (The launcher's own noChanges compares hashes in different formats, so it is used only by an older launcher.)
      const nothingToPublish =
        status.dirty === undefined || status.metadataCurrent === undefined
          ? status.noChanges
          : committedStateHashes.current.get(systemId) === stateHash &&
            !status.dirty &&
            status.metadataCurrent &&
            !status.evidenceWorkPending;
      if (nothingToPublish) {
        committedStateHashes.current.set(systemId, stateHash);
        updateHealth(systemId, {
          status: 'healthy',
          lastSaved: status.saved,
          lastBackup: status.backup || status.saved,
          message:
            'No pending database or evidence changes were found in the protected local workspace.'
        });
        return {
          saved: status.saved,
          backup: status.backup,
          unchanged: true,
          noChanges: true,
          evidenceFastPath: true,
          stateHash,
          publishedFiles: 0,
          completedFiles: 0,
          completionErrors: [],
          compressedForPublication: 0,
          deferredLocalPdfs: 0,
          reusedFiles: 0,
          archivedConflicts: 0
        };
      }
      onPhase?.(
        'Preparing Evidence',
        status.evidenceWorkPending
          ? `${status.pendingEvidenceCount} indexed evidence file${status.pendingEvidenceCount === 1 ? ' is' : 's are'} pending or recovery work is required.`
          : 'Only database records changed; evidence processing will be skipped.'
      );
      const { database, csv } = await systemCommitPayload(nextSystems, nextUsers, systemId);
      throwIfSyncCancelled(signal);
      onPhase?.(
        'Publishing to Shared Drive',
        status.evidenceWorkPending
          ? 'Transferring and verifying pending evidence before publishing the database.'
          : 'Publishing the changed database and backup without scanning evidence.'
      );
      updateHealth(systemId, {
        status: 'saving',
        message: status.evidenceWorkPending
          ? 'Publishing pending evidence and database changes to the shared drive…'
          : 'Publishing database changes to the shared drive…'
      });
      const progressController = new AbortController(),
        stopProgress = () => progressController.abort();
      signal?.addEventListener('abort', stopProgress, { once: true });
      const progressMonitor = onPhase
        ? monitorWorkspacePublication(h, progressController.signal, onPhase)
        : Promise.resolve();
      let response: Response;
      try {
        response = await portableRequest(h, 'workspace-publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ database, csv }),
          signal
        });
      } finally {
        progressController.abort();
        signal?.removeEventListener('abort', stopProgress);
        await progressMonitor;
      }
      throwIfSyncCancelled(signal);
      onPhase?.(
        'Verifying Shared Publication',
        'Validating the launcher publication receipt and committed database.'
      );
      const result = await decodeJsonResponse(
        response,
        'Workspace publication',
        decodePublishResponse,
        100 * 1024 * 1024
      );
      throwIfSyncCancelled(signal);
      if (result.manifest && !result.noChanges)
        await applyVerifiedSystemManifest(systemId, result.manifest);
      else committedStateHashes.current.set(systemId, stateHash);
      onPhase?.(
        'Finalizing Session Commit',
        'Updating local publication receipts and completion status.'
      );
      const deferredWarning = result.deferredLocalPdfs
          ? ` ${result.deferredLocalPdfs} unfinished local PDF${result.deferredLocalPdfs === 1 ? ' remains' : 's remain'} available for Sync review.`
          : '',
        compressionSummary = result.compressedForPublication
          ? ` ${result.compressedForPublication} associated PDF${result.compressedForPublication === 1 ? ' was' : 's were'} validated and zipped locally before upload.`
          : '';
      const completionWarning = result.completionErrors?.length
        ? ` ${result.completionErrors.length} local publication warning${result.completionErrors.length === 1 ? ' needs' : 's need'} review; recoverable work and verified shared publication still succeeded.`
        : '';
      const message = result.noChanges
        ? 'No pending changes were found. The database and evidence files were left untouched.'
        : result.evidenceFastPath
          ? 'Database changes were published without scanning, compressing, or verifying evidence files.'
          : `Session published to the shared drive. ${result.publishedFiles ?? 0} verified evidence file${result.publishedFiles === 1 ? '' : 's'} published; ${result.completedFiles ?? 0} local cop${result.completedFiles === 1 ? 'y was' : 'ies were'} moved to Complete.${compressionSummary}${result.reusedFiles ? ` ${result.reusedFiles} existing shared ZIP${result.reusedFiles === 1 ? ' was' : 's were'} reused.` : ''}${result.archivedConflicts ? ` ${result.archivedConflicts} routed or conflicting file cop${result.archivedConflicts === 1 ? 'y was' : 'ies were'} preserved with a review filename.` : ''}${completionWarning}${deferredWarning}`;
      updateHealth(systemId, {
        status: 'healthy',
        lastSaved: result.saved,
        lastBackup: result.backup ?? result.saved,
        message
      });
      return result;
    })();
    publicationBySystem.current.set(systemId, { stateHash, promise });
    try {
      return await promise;
    } finally {
      if (publicationBySystem.current.get(systemId)?.promise === promise)
        publicationBySystem.current.delete(systemId);
    }
  }

  async function runQueuedEvidenceMoves(
    root: StorageRoot,
    systemId: string,
    progress?: (done: number, total: number, label: string) => void
  ) {
    const system = systems.find(item => item.id === systemId);
    if (!system?.pendingEvidenceMoves?.length) return { systems, users, warnings: [] as string[] };
    const result = await runPendingEvidenceMoves(system, users, {
      archiveMany: (owner, artifacts) => archiveArtifactsBatch(root, owner, artifacts),
      archive: async (owner, artifact) => {
        const located = await artifactEvidenceReference(root, owner as UserRecord, artifact);
        return withStorageMutationTimeout(`Archiving ${artifact.filename}`, signal =>
          archiveEvidence(
            root,
            {
              id: `commit:${owner.id}:${located.path}`,
              userId: owner.id,
              kind: artifact.kind,
              filename: artifact.filename,
              path: located.path,
              currentFilename: artifact.filename,
              ref: located.ref
            },
            signal
          )
        );
      },
      relabel: async user => {
        const relabeled = await relabelUserArtifacts(root, user, user),
          { issueDetails, reconciledRecord } = editedUserEvidenceReconciliation(
            user,
            user.artifacts,
            relabeled.moves,
            relabeled.issues,
            currentActor()
          );
        return { user: reconciledRecord, issues: relabeled.issues.length, detail: issueDetails };
      },
      restoreSaar: user => restoreDisabledSaarForReactivation(root, user),
      archiveDeletedUser: (user, systemUsers) =>
        archiveAllUserEvidence(root, user as unknown as UserRecord, systemUsers, target =>
          refreshEvidenceLocations(target)
        ),
      isArchived: insideArchiveTree,
      isMissing: isMissingEvidenceError,
      isFatal: error => error instanceof SessionLeaseLostError,
      describe: error => errorDetail(error, 'The file could not be moved.'),
      actor: currentActor(),
      onProgress: progress
    });
    const nextSystems = systems.map(item => (item.id === systemId ? result.system : item));
    await writeSystemManifest(root, systemId, nextSystems, result.users);
    setSystems(nextSystems);
    setUsers(result.users);
    for (const line of result.audit) warnAuditFailure(await appendAudit(line, systemId));
    return { systems: nextSystems, users: result.users, warnings: result.warnings };
  }

  async function publishForShutdown(root: StorageRoot, systemId: string) {
    const queued = await runQueuedEvidenceMoves(root, systemId),
      result = await withOperationTimeout(
        signal => publishSystemWorkspace(root, systemId, queued.systems, queued.users, signal),
        {
          timeoutMs: shutdownPublicationTimeoutMs,
          maxTimeoutMs: shutdownPublicationTimeoutMs,
          message: 'Final shared publication is still running in the Windows launcher.'
        }
      );
    return { performed: result.noChanges !== true, result };
  }

  async function releaseLeaseForShutdown(root: StorageRoot) {
    return withOperationTimeout(signal => releaseLease(root, sessionId, signal), {
      timeoutMs: shutdownLeaseReleaseTimeoutMs,
      maxTimeoutMs: shutdownLeaseReleaseTimeoutMs,
      message:
        'The shared-folder lease release did not finish within 15 seconds. Its short expiration period will still make the session recoverable.'
    });
  }

  async function disconnectForInactivity(systemId: string, root?: StorageRoot) {
    if (idleDisconnectPending.current) return;
    idleDisconnectPending.current = true;
    try {
      if (trackerWindow().__portableHost) {
        const request = await portableFetch(
          fetch,
          '/api/logoff',
          'idle logoff',
          {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            keepalive: true,
            headers: launcherHeaders()
          },
          false,
          0,
          10000
        );
        if (!request.ok)
          throw new Error('The Windows launcher did not accept the idle shutdown request.');
      }
      if (root && isPortableRoot(root) && !publicationBySystem.current.has(systemId))
        await waitForPortableStorageIdle(operation =>
          setSessionMessage(
            `The inactivity limit was reached. Waiting for ${operation} to finish before the final verified save and shutdown…`
          )
        );
      if (accessMode === 'read-only') {
        if (
          root &&
          !(await appendAudit(
            'READ-ONLY SESSION END: inactivity timeout after 15 minutes',
            systemId
          ))
        )
          throw new Error(
            'The tamper-evident audit record could not be extended before idle shutdown.'
          );
      } else if (root) {
        let publication;
        try {
          publication = await publishForShutdown(root, systemId);
        } catch (error) {
          if (!(error instanceof PortableStorageBusyError) || !isPortableRoot(root)) throw error;
          await waitForPortableStorageIdle(
            operation =>
              setSessionMessage(
                `The inactivity limit was reached. Waiting for ${operation} to finish before retrying the final verified save…`
              ),
            30_000
          );
          publication = await publishForShutdown(root, systemId);
        }
        if (
          !(await appendAudit(
            publication.performed
              ? 'FULL ACCESS SESSION IDLE: local workspace published and shared backup completed before operator disconnect'
              : 'FULL ACCESS SESSION IDLE: protected local status confirmed no pending database, evidence, or recovery changes before operator disconnect',
            systemId
          ))
        )
          throw new Error(
            'The tamper-evident audit record could not be extended after the final idle publication check.'
          );
        await releaseLeaseForShutdown(root);
      }
      if (trackerWindow().__portableHost) {
        setSessionMessage(
          'The inactivity limit was reached. The final save is complete and A.U.D.I.T. is closing.'
        );
        setSessionState('logged-off');
        const ready = await portableFetch(
          fetch,
          '/api/shutdown-ready',
          'idle shutdown ready',
          {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            keepalive: true,
            headers: launcherHeaders()
          },
          false,
          0,
          10000
        );
        if (!ready.ok)
          throw new Error('The Windows launcher could not confirm idle shutdown readiness.');
      } else {
        setSessionMessage(
          `Your ${accessMode === 'read-only' ? 'Read-Only' : 'Full Access'} session was disconnected after 15 minutes without activity.`
        );
        setSessionState('idle');
      }
    } catch (error) {
      if (trackerWindow().__portableHost) {
        void reportOperationalError(
          'Idle disconnect publication failed; protected local recovery state was retained.',
          error,
          systemId
        );
        if (accessMode === 'full') await launcherPost('/api/backup-failed', true);
        await launcherPost('/api/shutdown-ready', true);
        setSessionMessage(
          'The shared publication did not finish before the shutdown limit. The protected local workspace was retained for recovery on the next launch.'
        );
        setSessionState('logged-off');
      } else {
        const reported = await reportOperationalError(
          'Idle disconnect publication failed.',
          error,
          systemId
        );
        setSessionMessage(
          `${reported.message}\n\nThe session remains recoverable. Select Try to Reconnect after the active operation finishes.`
        );
        setSessionState('blocked');
      }
    } finally {
      idleDisconnectPending.current = false;
    }
  }

  async function prepareShutdown(reason: string) {
    if (shutdownStarted.current) return;
    shutdownStarted.current = true;
    syncAbort.current?.abort();
    const systemId = trackerWindow().__activeSystemId,
      root = rootFor(systemId);
    if (trackerWindow().__portableHost) await launcherPost('/api/browser-closing', true);
    try {
      if (root && systemId && sessionState === 'active') {
        if (accessMode === 'read-only')
          warnAuditFailure(
            await appendAudit(`READ-ONLY SESSION END: ${oneLine(reason)}`, systemId)
          );
        else {
          const publication = await publishForShutdown(root, systemId);
          warnAuditFailure(
            await appendAudit(
              publication.performed
                ? `FULL ACCESS APPLICATION SHUTDOWN: local workspace published, final backup completed; reason ${oneLine(reason)}`
                : `FULL ACCESS APPLICATION SHUTDOWN: protected local status confirmed no pending database, evidence, or recovery changes; reason ${oneLine(reason)}`,
              systemId
            )
          );
          await releaseLeaseForShutdown(root);
        }
      }
    } catch (error) {
      void reportOperationalError(
        'Final workspace publication failed; protected local recovery state was retained.',
        error,
        systemId
      );
      if (accessMode === 'full') await launcherPost('/api/backup-failed', true);
    } finally {
      await launcherPost('/api/shutdown-ready', true);
    }
  }

  async function mapFolder(targetSystemId = effectiveSelected) {
    if (accessMode === 'unselected') return;
    if (syncAbort.current) {
      notify('Stop the current Sync before mapping another system folder.', 'warning');
      return;
    }
    const readOnly = accessMode === 'read-only';
    let h: StorageRoot | undefined,
      acquired = false,
      accepted = false,
      mappedSystemId = targetSystemId,
      verifiedLastLogon: LastLogonRecord | undefined;
    try {
      let existing: {
          systems: SystemRecord[];
          users: UserRecord[];
          recognitionAliases: RecognitionAlias[];
        } | null,
        pendingSelection: string | undefined;
      const current = systems.find(s => s.id === targetSystemId);
      // The launcher only inspects the chosen folder; nothing is mapped until the checks below accept it, so a refusal changes nothing.
      // Opening a different system's folder leaves the open one the way switching systems does: its workspace is published and its editor lease released.
      const leaveOpenSystem = async () => {
        const previous = trackerWindow().__activeSystemId,
          previousRoot =
            previous && previous !== targetSystemId && sessionState === 'active'
              ? rootFor(previous)
              : undefined;
        if (!previous || !previousRoot) return;
        const name = systems.find(item => item.id === previous)?.name ?? previous;
        if (readOnly) {
          warnAuditFailure(
            await appendAudit(`READ-ONLY SESSION SWITCH: leaving system ${name}`, previous)
          );
          return;
        }
        await publishSystemWorkspace(previousRoot, previous, systems, users);
        warnAuditFailure(
          await appendAudit(
            `FULL ACCESS SYSTEM SWITCH: local workspace published before leaving system ${name}`,
            previous
          )
        );
        await releaseLease(previousRoot, sessionId);
      };
      const confirmFolder = async () => {
        if (pendingSelection && h && isPortableRoot(h)) {
          const confirmed = await decodeJsonResponse(
            await portableRequest(
              h,
              `select-confirm?selection=${encodeURIComponent(pendingSelection)}`,
              { method: 'POST' }
            ),
            'Folder selection',
            decodeSelectedFolderResponse
          );
          pendingSelection = undefined;
          h = { ...h, name: confirmed.folderName ?? h.name };
        }
        accepted = true;
        await leaveOpenSystem();
      };
      if (trackerWindow().__portableHost) {
        const storageId = targetSystemId || uid(),
          provisional: PortableRoot = { kind: 'portable', systemId: storageId, name: '' },
          response = await portableRequest(provisional, readOnly ? 'select-readonly' : 'select', {
            method: 'POST'
          }),
          selection = await decodeJsonResponse(
            response,
            'Folder selection',
            decodeSelectedFolderResponse
          );
        if (selection.cancelled) return;
        pendingSelection = selection.selection;
        h = { ...provisional, name: selection.folderName ?? 'Mapped system folder' };
        if (selection.manifest) {
          const normalized = decodeTrackerManifest(selection.manifest);
          if (!normalized)
            throw new Error('The selected folder contains an invalid system manifest.');
          existing = stripDemoData(normalized);
        } else existing = null;
      } else {
        const picker = trackerWindow().showDirectoryPicker;
        if (!picker) {
          notify(
            'Folder mapping requires Chrome or Edge. Details: this browser does not expose the required folder-selection API. Audit: no mapped system audit log is available.',
            'warning',
            'Folder Mapping Unavailable'
          );
          return;
        }
        h = await picker({ mode: readOnly ? 'read' : 'readwrite' });
        if (!readOnly) await h.getDirectoryHandle('Template', { create: true });
        existing = readOnly ? await readManifestReadOnly(h) : await readManifest(h);
      }
      let nextSystems = systems,
        nextUsers = users;
      if (existing) {
        if (existing.systems.length !== 1)
          throw new Error(
            'This folder does not contain a single-system tracker manifest. Select the shared folder for one information system.'
          );
        const stored = existing.systems[0];
        if (current && stored.id !== current.id)
          throw new Error(`This folder belongs to ${stored.name}, not ${current.name}.`);
        await confirmFolder();
        mappedSystemId = stored.id;
        nextSystems = [...systems.filter(s => s.id !== stored.id), stored];
        nextUsers = [
          ...users.filter(u => u.systemId !== stored.id),
          ...existing.users.filter(u => u.systemId === stored.id)
        ];
        setSystems(nextSystems);
        setUsers(nextUsers);
        setRecognitionAliases(currentAliases => [
          ...currentAliases.filter(alias => alias.systemId !== stored.id),
          ...existing.recognitionAliases.filter(alias => alias.systemId === stored.id)
        ]);
        setSelected(stored.id);
      } else {
        if (readOnly)
          throw new Error(
            'Read-Only Access requires an existing initialized A.U.D.I.T. system folder.'
          );
        if (!current)
          throw new Error(
            'Add an information system first, or select a folder that already contains a system manifest.'
          );
        await confirmFolder();
        mappedSystemId = current.id;
        setSelected(current.id);
      }
      const mappedLease = readOnly ? { acquired: true } : await acquireLease(h, sessionId);
      if (!mappedLease.acquired) {
        const holder = leaseHolderMessage(mappedLease),
          error = new SessionLeaseLostError(holder);
        systemRoots().set(mappedSystemId, h);
        trackerWindow().__activeSystemId = mappedSystemId;
        setFolderNames(names => ({ ...names, [mappedSystemId]: h!.name }));
        presentLastLogon(
          await readLastLogon(h).catch(() => emptyLastLogonRecord()),
          mappedSystemId,
          nextSystems
        );
        await activateReadOnlyRecovery(
          mappedSystemId,
          'Mapped-folder editor lease acquisition failed.',
          error,
          `${holder} The mapped system is available in Read-Only mode.`,
          `${holder} Protected Read-Only status is available.`
        );
        warnAuditFailure(
          await appendAudit(
            'READ-ONLY SESSION START: mapped system opened without Full Access because another operator owns the exclusive editor lease',
            mappedSystemId
          )
        );
        return { handle: h, systemId: mappedSystemId };
      }
      acquired = !readOnly;
      systemRoots().set(mappedSystemId, h);
      trackerWindow().__activeSystemId = mappedSystemId;
      void flushPendingErrorReports(mappedSystemId);
      setFolderNames(names => ({ ...names, [mappedSystemId!]: h!.name }));
      if (!readOnly) {
        try {
          if (!existing) {
            await writeSystemManifest(h, mappedSystemId, nextSystems, nextUsers);
            await publishSystemWorkspace(h, mappedSystemId, nextSystems, nextUsers);
          }
          updateHealth(mappedSystemId, {
            status: 'checking',
            message: 'Running required startup integrity verification…'
          });
          const verification = await verifyMappedStorageHealth(h, mappedSystemId, true, true);
          verifiedLastLogon = verification.lastLogon;
          recordVerificationRecovery(mappedSystemId, verification);
          updateHealth(mappedSystemId, {
            status: 'healthy',
            lastSaved: verification.saved,
            lastBackup: verification.backup,
            message: `Startup health verified the live database checksum, ${verification.filename}, and ${verification.auditEntries} audit entries${verification.checksumInitialized ? ' and established the legacy database checksum baseline' : ''}.${verification.backupRecoveryWarning ? ` ${verification.backupRecoveryWarning}` : ''}`
          });
        } catch (error) {
          if (
            await offerLegacyWorkspaceRecovery(
              error,
              h,
              mappedSystemId,
              'Mapped-folder startup storage verification failed.'
            )
          )
            return { handle: h, systemId: mappedSystemId };
          await releaseLease(h, sessionId);
          acquired = false;
          const reported = await reportOperationalError(
            'Mapped-folder startup storage verification failed.',
            error,
            mappedSystemId,
            { audit: false }
          );
          await activateReadOnlyRecovery(
            mappedSystemId,
            'Mapped-folder startup storage verification failed.',
            error,
            `Full Access was not opened because startup integrity verification failed. Read-Only Access remains available. ${reported.message}`,
            reported.detail
          );
          return { handle: h, systemId: mappedSystemId };
        }
      }
      if (!verifiedLastLogon)
        verifiedLastLogon = await readLastLogon(h).catch(() => emptyLastLogonRecord());
      presentLastLogon(verifiedLastLogon, mappedSystemId, nextSystems);
      setSessionState('active');
      setSessionMessage('');
      lastActivity.current = Date.now();
      warnAuditFailure(
        await appendAudit(
          `${readOnly ? 'READ-ONLY SESSION START' : 'MAP SYSTEM FOLDER'}: ${nextSystems.find(s => s.id === mappedSystemId)?.name}; loaded ${nextUsers.filter(u => u.systemId === mappedSystemId).length} users${readOnly ? '; no editor lease acquired' : '; startup integrity verified; Sync not started'}`,
          mappedSystemId
        )
      );
      if (readOnly)
        updateHealth(mappedSystemId, {
          status: 'healthy',
          message: 'Read-Only access is active. Status lookup and evidence viewing are available.'
        });
      return { handle: h, systemId: mappedSystemId };
    } catch (error) {
      if (acquired && h) await releaseLease(h, sessionId);
      const reported = !isSyncCancellation(error)
        ? await showOperationalError(
            'System folder mapping failed.',
            error,
            mappedSystemId || targetSystemId
          )
        : undefined;
      if (!accepted) return;
      /* refused before anything was mapped: the current session and its health stay as they were */ if (
        mappedSystemId &&
        rootFor(mappedSystemId) === h
      )
        systemRoots().delete(mappedSystemId);
      updateHealth(mappedSystemId || targetSystemId, {
        status: 'error',
        message: reported?.detail ?? errorDetail(error, 'Folder mapping failed.')
      });
      setSessionState('unmapped');
      return;
    }
  }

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
