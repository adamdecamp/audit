import { type StorageRoot } from '../application/tracker-workflow-types.ts';
import { PortableStorageBusyError, portableFetch } from '../lib/portable-request-utils.ts';
import {
  appendAudit,
  isPortableRoot,
  reportOperationalError,
  rootFor,
  shutdownPublicationTimeoutMs,
  trackerWindow,
  waitForPortableStorageIdle
} from './storage-session.ts';
import { launcherHeaders, launcherPost } from '../infrastructure/launcher-session-client.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import { releaseLease, shutdownLeaseReleaseTimeoutMs, warnAuditFailure } from './system-storage.ts';
import { withOperationTimeout } from '../lib/operation-timeout.ts';
import type { WorkspaceSessionContext } from './workspace-session.ts';
import type { createWorkspacePublication } from './workspace-publication.ts';

/**
 * Logging off, disconnecting after inactivity, preparing for shutdown, and ending a blocked session, each publishing what
 * it can and releasing the lease, for the workspace and session lifecycle. createWorkspaceSession builds it on each
 * render with the same context.
 */
export function createWorkspaceShutdown(
  context: WorkspaceSessionContext,
  {
    runQueuedEvidenceMoves,
    publishSystemWorkspace
  }: {
    runQueuedEvidenceMoves: ReturnType<typeof createWorkspacePublication>['runQueuedEvidenceMoves'];
    publishSystemWorkspace: ReturnType<typeof createWorkspacePublication>['publishSystemWorkspace'];
  }
) {
  const {
    accessMode,
    idleDisconnectPending,
    publicationBySystem,
    sessionId,
    sessionState,
    setModal,
    setSessionMessage,
    setSessionState,
    shutdownStarted,
    syncAbort
  } = context;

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

  return { disconnectForInactivity, prepareShutdown, logOff, endBlockedSession };
}
