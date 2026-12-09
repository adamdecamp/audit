import type { Dispatch, RefObject, SetStateAction } from 'react';
import { sha256Hex } from '../application/backup-utils.ts';
import {
  publicationPhaseLabel,
  publicationPollDelay
} from '../application/publication-progress.ts';
import {
  type PortableRoot,
  type StorageHealth,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import {
  type PublishResponse,
  decodePublishResponse,
  decodeWorkspacePublicationProgress,
  decodeWorkspaceStatusResponse
} from '../infrastructure/portable-contracts.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import {
  appendAudit,
  browserOperationalDirectory,
  browserSupportDirectory,
  isPortableRoot,
  manifestChecksumFilename,
  manifestFilename,
  portableNetworkWriteTimeoutMs,
  portableRequest,
  requireActiveLease,
  rootFor
} from './storage-session.ts';
import {
  trackedBackupWrite,
  warnAuditFailure,
  writeTextFile,
  writeVersionedBackup
} from './system-storage.ts';
import { type SaveGenerations } from '../application/sync-review-guard.ts';
import { type SystemCommitPayloadCache } from '../application/system-commit-service.ts';

/** What saving the local database and publishing the shared workspace use from the page. */
export type WorkspacePublicationContext = {
  applyVerifiedSystemManifest: (systemId: string, value: unknown) => Promise<unknown>;
  committedStateHashes: RefObject<Map<string, string>>;
  effectiveSelected: string;
  publicationBySystem: RefObject<
    Map<string, { stateHash: string; promise: Promise<PublishResponse> }>
  >;
  recognitionAliases: RecognitionAlias[];
  saveGenerations: SaveGenerations;
  setRecognitionAliases: Dispatch<SetStateAction<RecognitionAlias[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  storageHealth: Record<string, StorageHealth>;
  systemCommitPayload: (
    nextSystems: SystemRecord[],
    nextUsers: UserRecord[],
    systemId: string,
    nextAliases?: RecognitionAlias[]
  ) => ReturnType<SystemCommitPayloadCache['get']>;
  systemCommitState: (
    nextSystems: SystemRecord[],
    nextUsers: UserRecord[],
    systemId: string,
    nextAliases?: RecognitionAlias[]
  ) => ReturnType<SystemCommitPayloadCache['getState']>;
  systems: SystemRecord[];
  updateHealth: (systemId: string, update: Partial<StorageHealth>) => void;
  users: UserRecord[];
};

/**
 * Saving the local database and its backup, saving recognition aliases, and publishing the shared workspace. The
 * page calls this on every render, so each function sees that render's state, as it did when these were declared
 * inside the page component.
 */
export function createWorkspacePublication(context: WorkspacePublicationContext) {
  const {
    applyVerifiedSystemManifest,
    committedStateHashes,
    effectiveSelected,
    publicationBySystem,
    recognitionAliases,
    saveGenerations,
    setRecognitionAliases,
    setUsers,
    storageHealth,
    systemCommitPayload,
    systemCommitState,
    systems,
    updateHealth,
    users
  } = context;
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
  async function saveRecognitionAliases(
    nextAliases: RecognitionAlias[],
    action: string,
    nextUsers = users
  ) {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) throw new Error('Map the selected information system folder first.');
    setRecognitionAliases(nextAliases);
    if (nextUsers !== users) setUsers(nextUsers);
    await writeSystemManifest(root, systemId, systems, nextUsers, undefined, nextAliases);
    warnAuditFailure(await appendAudit(action, systemId));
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
  return { writeSystemManifest, saveRecognitionAliases, publishSystemWorkspace };
}
