import { type Dispatch, type SetStateAction, type RefObject } from 'react';
import { type StorageRoot, type StorageHealth } from '../application/tracker-workflow-types.ts';
import { type SystemCommitState } from '../application/system-commit-service.ts';
import {
  type PublishResponse,
  decodeWorkspaceStatusResponse
} from '../infrastructure/portable-contracts.ts';
import {
  type AccessMode,
  accessModeCanWrite,
  automaticSaveAllowed,
  idleActivityTime,
  idleClockBusy,
  idleTimeoutMs,
  sessionIdleExpired
} from '../lib/session-utils.ts';
import { PortableStorageBusyError, SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import { type SessionChangeSummary } from '../components/SessionChangeIndicator.tsx';
import {
  activePortableStorageRequests,
  backgroundSaveDebounceMs,
  isPortableRoot,
  leaseHolderMessage,
  leaseRenewMs,
  portableRequest,
  renewOrReacquireLease,
  reportOperationalError,
  rootFor,
  trackerWindow
} from './storage-session.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { errorDetail } from '../lib/error-utils.ts';
import { launcherPost } from '../infrastructure/launcher-session-client.ts';

// The bodies of the page's session effects (activity tracking, the background save, and the session change summary),
// split out of page-effects.ts. Each effect, its dependency list, and the comments on why stay in app/page.tsx; it
// calls one of these with what it uses.

/** What trackSessionActivity uses from the page. */
export type SessionActivityContext = {
  accessMode: AccessMode;
  disconnectForInactivity: (systemId: string, root?: StorageRoot) => Promise<void>;
  idleDisconnectPending: RefObject<boolean>;
  lastActivity: RefObject<number>;
  leaseRenewPending: RefObject<boolean>;
  processingRunning: RefObject<boolean>;
  publicationBySystem: RefObject<
    Map<string, { stateHash: string; promise: Promise<PublishResponse> }>
  >;
  sessionId: string;
  sessionState: 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: Dispatch<
    SetStateAction<'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked'>
  >;
  syncAbort: RefObject<AbortController | null>;
  syncInProgress: RefObject<boolean>;
};

/**
 * Publishes the session to the launcher bridge, records operator activity, and runs the lease timer.
 * Returns the cleanup that removes the listeners and stops the timer.
 */
export function trackSessionActivity(context: SessionActivityContext) {
  const {
    accessMode,
    disconnectForInactivity,
    idleDisconnectPending,
    lastActivity,
    leaseRenewPending,
    processingRunning,
    publicationBySystem,
    sessionId,
    sessionState,
    setSessionMessage,
    setSessionState,
    syncAbort,
    syncInProgress
  } = context;
  trackerWindow().__trackerSessionId = sessionId;
  trackerWindow().__trackerAccessMode = accessMode;
  const activity = () => {
    if (sessionState === 'active') lastActivity.current = Date.now();
  };
  document.addEventListener('pointerdown', activity);
  document.addEventListener('keydown', activity);
  document.addEventListener('wheel', activity, { passive: true });
  const protectedOperationActive = (systemId: string) =>
    syncInProgress.current || publicationBySystem.current.has(systemId);
  const timer = setInterval(() => {
    const systemId = trackerWindow().__activeSystemId;
    if (!systemId || sessionState !== 'active') return;
    const root = rootFor(systemId),
      protectedWork = protectedOperationActive(systemId),
      idleBusy = idleClockBusy(
        protectedWork,
        processingRunning.current,
        activePortableStorageRequests.size
      );
    lastActivity.current = idleActivityTime(lastActivity.current, idleBusy, Date.now());
    if (sessionIdleExpired(Date.now(), lastActivity.current, idleBusy, idleTimeoutMs)) {
      if (!idleDisconnectPending.current) void disconnectForInactivity(systemId, root);
      return;
    }
    if (!root || accessMode !== 'full' || leaseRenewPending.current || protectedWork) return;
    leaseRenewPending.current = true;
    void renewOrReacquireLease(root, sessionId)
      .then(result => {
        if (!result.acquired) {
          if (protectedOperationActive(systemId)) return;
          syncAbort.current?.abort();
          const holder = leaseHolderMessage(result);
          setSessionMessage(`${holder} Reconnect to continue.`);
          setSessionState('blocked');
          void reportOperationalError(
            'Session lease renewal failed.',
            new SessionLeaseLostError(holder),
            systemId,
            { audit: false }
          );
        }
      })
      .catch(async error => {
        if (protectedOperationActive(systemId)) return;
        syncAbort.current?.abort();
        const reported = await reportOperationalError(
          'Session lease renewal failed.',
          error,
          systemId,
          { audit: false }
        );
        setSessionMessage(reported.message);
        setSessionState('blocked');
      })
      .finally(() => {
        leaseRenewPending.current = false;
      });
  }, leaseRenewMs);
  return () => {
    document.removeEventListener('pointerdown', activity);
    document.removeEventListener('keydown', activity);
    document.removeEventListener('wheel', activity);
    clearInterval(timer);
  };
}

/** What saveWorkspaceInBackground uses from the page. */
export type BackgroundSaveContext = {
  accessMode: AccessMode;
  hydrated: boolean;
  selected: string;
  sessionState: 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: Dispatch<
    SetStateAction<'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked'>
  >;
  syncRunning: boolean;
  systems: SystemRecord[];
  updateHealth: (systemId: string, update: Partial<StorageHealth>) => void;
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
 * Saves the actively leased system after edits, coalescing rapid changes and retrying failed saves.
 * Returns the cleanup that cancels a pending save.
 */
export function saveWorkspaceInBackground(context: BackgroundSaveContext) {
  const {
    accessMode,
    hydrated,
    selected,
    sessionState,
    setSessionMessage,
    setSessionState,
    syncRunning,
    systems,
    updateHealth,
    users,
    writeSystemManifest
  } = context;
  if (!automaticSaveAllowed(hydrated, sessionState, syncRunning, accessMode)) return;
  const systemId = selected || trackerWindow().__activeSystemId,
    root = rootFor(systemId);
  if (!systemId || !root) return;
  let cancelled = false,
    timer: number | undefined;
  const save = async (attempt = 0) => {
    try {
      await writeSystemManifest(root, systemId, systems, users);
      if (!cancelled)
        setSessionMessage(current =>
          current.startsWith('A background save was deferred') ? '' : current
        );
    } catch (error) {
      if (cancelled) return;
      if (error instanceof PortableStorageBusyError) {
        setSessionMessage(
          'A background save was deferred while another verified storage operation was finishing. Your exclusive session remains active.'
        );
        updateHealth(systemId, {
          status: 'checking',
          message: 'Background save deferred until the active storage operation completes.'
        });
        if (attempt < 12) {
          timer = window.setTimeout(() => void save(attempt + 1), 5000);
          return;
        }
        await reportOperationalError(
          'Automatic shared-system save remained deferred for one minute.',
          error,
          systemId
        );
        updateHealth(systemId, {
          status: 'error',
          message:
            'Background save remains pending; the session is still active and the next record change or shutdown will retry it.'
        });
        return;
      }
      const reported = await reportOperationalError(
        'Automatic shared-system save failed.',
        error,
        systemId
      );
      setSessionMessage(reported.message);
      setSessionState('blocked');
    }
  };
  // Coalesce rapid edits; explicit operations still save immediately.
  void launcherPost('/api/backup-dirty', true);
  timer = window.setTimeout(() => void save(), backgroundSaveDebounceMs);
  return () => {
    cancelled = true;
    if (timer !== undefined) window.clearTimeout(timer);
  };
}

/** What refreshSessionChangeSummary uses from the page. */
export type SessionChangeSummaryContext = {
  accessMode: AccessMode;
  committedStateHashes: RefObject<Map<string, string>>;
  effectiveSelected: string;
  hydrated: boolean;
  sessionState: 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';
  setSessionChangeSummary: Dispatch<SetStateAction<SessionChangeSummary>>;
  storageHealth: Record<string, StorageHealth>;
  systemCommitState: (
    nextSystems: SystemRecord[],
    nextUsers: UserRecord[],
    systemId: string,
    nextAliases?: RecognitionAlias[]
  ) => Promise<SystemCommitState>;
  systems: SystemRecord[];
  users: UserRecord[];
};

/**
 * Refreshes the summary of local changes not yet published for the system in use.
 * Returns the cleanup that ignores a summary still being read.
 */
export function refreshSessionChangeSummary(context: SessionChangeSummaryContext) {
  const {
    accessMode,
    committedStateHashes,
    effectiveSelected,
    hydrated,
    sessionState,
    setSessionChangeSummary,
    storageHealth,
    systemCommitState,
    systems,
    users
  } = context;
  // Read-Only Access has no local changes to report, and the launcher refuses workspace-status without Full Access.
  const root = rootFor(effectiveSelected);
  if (
    !hydrated ||
    !effectiveSelected ||
    !root ||
    sessionState !== 'active' ||
    !accessModeCanWrite(accessMode)
  ) {
    queueMicrotask(() => setSessionChangeSummary({ state: 'unavailable' }));
    return;
  }
  const controller = new AbortController(),
    timer = window.setTimeout(
      () =>
        void (async () => {
          try {
            setSessionChangeSummary({ state: 'checking' });
            const { stateHash } = await systemCommitState(systems, users, effectiveSelected);
            if (isPortableRoot(root)) {
              const response = await portableRequest(root, 'workspace-status', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ stateHash }),
                  signal: controller.signal
                }),
                status = await decodeJsonResponse(
                  response,
                  'Workspace status',
                  decodeWorkspaceStatusResponse,
                  64 * 1024
                );
              // The launcher stores its own state hash format, which never equals this page's, so the database is judged by whether this page's state is saved locally and whether the launcher has local saves not yet published.
              const databaseChangePending =
                  status.dirty === undefined || status.metadataCurrent === undefined
                    ? status.databaseChangePending
                    : committedStateHashes.current.get(effectiveSelected) !== stateHash ||
                      status.dirty ||
                      !status.metadataCurrent,
                clean = !databaseChangePending && !status.evidenceWorkPending;
              setSessionChangeSummary({
                state: clean ? 'clean' : status.interruptedRecovery ? 'attention' : 'pending',
                databaseChangePending,
                pendingEvidenceCount: status.pendingEvidenceCount,
                interruptedRecovery: status.interruptedRecovery,
                lastCommittedAt: status.saved,
                message: status.interruptedRecovery
                  ? 'An interrupted publication or file transaction is preserved for recovery.'
                  : undefined
              });
              return;
            }
            const clean = committedStateHashes.current.get(effectiveSelected) === stateHash;
            setSessionChangeSummary({
              state: clean ? 'clean' : 'pending',
              databaseChangePending: !clean,
              pendingEvidenceCount: 0,
              lastCommittedAt: storageHealth[effectiveSelected]?.lastSaved
            });
          } catch (error) {
            if (!controller.signal.aborted)
              setSessionChangeSummary({
                state: 'unavailable',
                message: errorDetail(error, 'Local commit status could not be read.')
              });
          }
        })(),
      450
    );
  return () => {
    controller.abort();
    window.clearTimeout(timer);
  };
}
