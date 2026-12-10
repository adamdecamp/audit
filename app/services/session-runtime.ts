import { createSyncDigests } from '../application/sync-file-digests.ts';
import { type PendingSync } from '../application/tracker-workflow-types.ts';
import { type PublishResponse } from '../infrastructure/portable-contracts.ts';

/**
 * A value the session keeps for the life of the page and changes only in event handlers, effects, and timers.
 * Nothing reads one while rendering, so a change to it never needs to redraw the page.
 */
export type SessionValue<T> = { current: T };

/** The shared publication in flight for each system, with the state hash it publishes. */
export type PublicationInFlight = Map<
  string,
  { stateHash: string; promise: Promise<PublishResponse> }
>;

/**
 * The page's working state outside React: activity and processing flags, the Sync in progress, lease and
 * shutdown guards, and the per-system Sync reviews, committed hashes, publications, and content digests.
 * The page creates it once and hands its values to the workflows it builds on each render.
 */
export type SessionRuntime = {
  lastActivity: SessionValue<number>;
  processingRunning: SessionValue<boolean>;
  shutdownStarted: SessionValue<boolean>;
  mappingRestoreStarted: SessionValue<boolean>;
  syncAbort: SessionValue<AbortController | null>;
  syncInProgress: SessionValue<boolean>;
  leaseRenewPending: SessionValue<boolean>;
  idleDisconnectPending: SessionValue<boolean>;
  syncCheckpointWriteKey: SessionValue<string>;
  pendingSyncBySystem: SessionValue<Map<string, PendingSync>>;
  committedStateHashes: SessionValue<Map<string, string>>;
  publicationBySystem: SessionValue<PublicationInFlight>;
  syncDigests: SessionValue<ReturnType<typeof createSyncDigests>>;
};

/** A fresh runtime for a page opened at `openedAt`, which counts as its last activity. */
export function createSessionRuntime(openedAt: number): SessionRuntime {
  return {
    lastActivity: { current: openedAt },
    processingRunning: { current: false },
    shutdownStarted: { current: false },
    mappingRestoreStarted: { current: false },
    syncAbort: { current: null },
    syncInProgress: { current: false },
    leaseRenewPending: { current: false },
    idleDisconnectPending: { current: false },
    syncCheckpointWriteKey: { current: '' },
    pendingSyncBySystem: { current: new Map() },
    committedStateHashes: { current: new Map() },
    publicationBySystem: { current: new Map() },
    syncDigests: { current: createSyncDigests() }
  };
}

/** Sets `value` to `next` and says whether that changed it. */
export function changeSessionValue<T>(value: SessionValue<T>, next: T) {
  if (value.current === next) return false;
  value.current = next;
  return true;
}

/** Records whether a long process is running; the idle clock restarts when one finishes. */
export function recordProcessing(
  runtime: Pick<SessionRuntime, 'lastActivity' | 'processingRunning'>,
  running: boolean
) {
  if (runtime.processingRunning.current && !running) runtime.lastActivity.current = Date.now();
  runtime.processingRunning.current = running;
}
