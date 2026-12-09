import type { Dispatch, RefObject, SetStateAction } from 'react';
import { insideArchiveTree } from '../application/document-renamer-utils.ts';
import { runPendingEvidenceMoves } from '../application/pending-evidence-commit.ts';
import { editedUserEvidenceReconciliation } from '../application/sync-user-match-application.ts';
import { type StorageRoot } from '../application/tracker-workflow-types.ts';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import { launcherHeaders, launcherPost } from '../infrastructure/launcher-session-client.ts';
import { errorDetail, isMissingEvidenceError, oneLineText as oneLine } from '../lib/error-utils.ts';
import { withOperationTimeout } from '../lib/operation-timeout.ts';
import {
  PortableStorageBusyError,
  SessionLeaseLostError,
  portableFetch
} from '../lib/portable-request-utils.ts';
import {
  archiveAllUserEvidence,
  archiveArtifactsBatch,
  archiveEvidence,
  artifactEvidenceReference,
  refreshEvidenceLocations,
  relabelUserArtifacts,
  restoreDisabledSaarForReactivation
} from './evidence-storage.ts';
import {
  appendAudit,
  currentActor,
  isPortableRoot,
  reportOperationalError,
  rootFor,
  shutdownPublicationTimeoutMs,
  trackerWindow,
  waitForPortableStorageIdle
} from './storage-session.ts';
import {
  releaseLease,
  shutdownLeaseReleaseTimeoutMs,
  warnAuditFailure,
  withStorageMutationTimeout
} from './system-storage.ts';
import { type PublishResponse } from '../infrastructure/portable-contracts.ts';
import { type AccessMode } from '../lib/session-utils.ts';

type SessionState = 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';

/** What queued evidence moves, inactivity disconnect, and application shutdown use from the page. */
export type SessionShutdownContext = {
  accessMode: AccessMode;
  idleDisconnectPending: RefObject<boolean>;
  publicationBySystem: RefObject<
    Map<string, { stateHash: string; promise: Promise<PublishResponse> }>
  >;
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
  sessionId: string;
  sessionState: SessionState;
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: Dispatch<SetStateAction<SessionState>>;
  setSystems: Dispatch<SetStateAction<SystemRecord[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  shutdownStarted: RefObject<boolean>;
  syncAbort: RefObject<AbortController | null>;
  systems: SystemRecord[];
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
 * Queued evidence moves, final publication and lease release at shutdown, inactivity disconnect, and shutdown
 * itself. The page calls this on every render, so each function sees that render's state, as it did when these
 * were declared inside the page component.
 */
export function createSessionShutdown(context: SessionShutdownContext) {
  const {
    accessMode,
    idleDisconnectPending,
    publicationBySystem,
    publishSystemWorkspace,
    sessionId,
    sessionState,
    setSessionMessage,
    setSessionState,
    setSystems,
    setUsers,
    shutdownStarted,
    syncAbort,
    systems,
    users,
    writeSystemManifest
  } = context;
  // Runs the file moves record changes queued for this system, saves the result locally, and returns the records to publish.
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
  return {
    runQueuedEvidenceMoves,
    publishForShutdown,
    releaseLeaseForShutdown,
    disconnectForInactivity,
    prepareShutdown
  };
}
