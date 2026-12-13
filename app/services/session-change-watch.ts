import type { Dispatch, SetStateAction } from 'react';
import { type SessionValue } from './session-runtime.ts';
import { type SystemCommitPayloadCache } from '../application/system-commit-service.ts';
import type { SessionChangeSummary } from '../components/SessionChangeIndicator.tsx';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import { decodeWorkspaceStatusResponse } from '../infrastructure/portable-contracts.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { errorDetail } from '../lib/error-utils.ts';
import { waitForIdle } from '../lib/idle-wait.ts';
import { accessModeCanWrite } from '../lib/session-utils.ts';
import { isPortableRoot, portableRequest, rootFor } from './storage-session.ts';
import { type PageContext } from './page-context.ts';

/** What the session change indicator's status check uses from the page. */
export type SessionChangeWatchContext = Pick<
  PageContext,
  'accessMode' | 'effectiveSelected' | 'sessionState' | 'storageHealth' | 'systems' | 'users'
> & {
  committedStateHashes: SessionValue<Map<string, string>>;
  hydrated: boolean;
  setSessionChangeSummary: Dispatch<SetStateAction<SessionChangeSummary>>;
  systemCommitState: (
    nextSystems: SystemRecord[],
    nextUsers: UserRecord[],
    systemId: string,
    nextAliases?: RecognitionAlias[]
  ) => ReturnType<SystemCommitPayloadCache['getState']>;
};

/**
 * Checks, shortly after the records change, whether the selected system has local changes not yet committed, for the
 * session change indicator. The page's effect calls this with that render's state and returns the cleanup it gives
 * back, which cancels a pending check.
 */
export function watchSessionChanges(context: SessionChangeWatchContext) {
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
            // Serializing the whole system can take tens of milliseconds, so it waits for an idle moment.
            if (!(await waitForIdle(controller.signal))) return;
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
