import type { RefObject } from 'react';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import {
  idleActivityTime,
  idleClockBusy,
  idleTimeoutMs,
  sessionIdleExpired
} from '../lib/session-utils.ts';
import {
  activePortableStorageRequests,
  leaseHolderMessage,
  leaseRenewMs,
  renewOrReacquireLease,
  reportOperationalError,
  rootFor,
  trackerWindow
} from './storage-session.ts';
import { type StorageRoot } from '../application/tracker-workflow-types.ts';
import { type PublishResponse } from '../infrastructure/portable-contracts.ts';
import { type PageContext } from './page-context.ts';

/** What the lease renewal and idle timeout watch uses from the page. */
export type LeaseWatchContext = Pick<
  PageContext,
  | 'accessMode'
  | 'lastActivity'
  | 'sessionId'
  | 'sessionState'
  | 'setSessionMessage'
  | 'setSessionState'
  | 'syncAbort'
  | 'syncInProgress'
> & {
  disconnectForInactivity: (systemId: string, root?: StorageRoot) => Promise<unknown>;
  idleDisconnectPending: RefObject<boolean>;
  leaseRenewPending: RefObject<boolean>;
  processingRunning: RefObject<boolean>;
  publicationBySystem: RefObject<
    Map<string, { stateHash: string; promise: Promise<PublishResponse> }>
  >;
};

/**
 * Tracks operator activity, renews or reacquires the Full Access lease on a timer, and disconnects an idle session.
 * The page's lease effect calls this with that render's state and returns the cleanup it gives back.
 */
export function watchLeaseAndIdle(context: LeaseWatchContext) {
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
