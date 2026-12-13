'use client';
import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { advanceSyncJob, syncStageForProgress } from '../application/sync-job-state.ts';
import type { PendingSync } from '../application/tracker-workflow-types.ts';
import type { ProcessingStatus } from '../components/ProcessingPanel.tsx';
import type { SessionState } from '../services/page-context.ts';
import { changeSessionValue, type SessionValue } from '../services/session-runtime.ts';
import { rootFor, trackerWindow } from '../services/storage-session.ts';
import { activeSyncJobs } from '../services/sync-session.ts';
import { persistSyncJob, readSyncJob } from '../services/system-storage.ts';

type SyncJobCheckpointInput = {
  hydrated: boolean;
  pendingSync: PendingSync | null;
  processing: ProcessingStatus | null;
  selected: string;
  sessionState: SessionState;
  setSessionMessage: Dispatch<SetStateAction<string>>;
  syncCheckpointWriteKey: SessionValue<string>;
};

/**
 * Keeps the active system's Sync job checkpoint current while Sync runs, and offers to resume a Sync that stopped
 * part way once the selected system's session is active.
 */
export function useSyncJobCheckpoint(input: SyncJobCheckpointInput) {
  const {
    hydrated,
    pendingSync,
    processing,
    selected,
    sessionState,
    setSessionMessage,
    syncCheckpointWriteKey
  } = input;
  useEffect(() => {
    const systemId = trackerWindow().__activeSystemId;
    if (!systemId || !processing) return;
    const root = rootFor(systemId),
      job = activeSyncJobs.get(systemId);
    if (!root || !job) return;
    const stage = syncStageForProgress(job.stage, processing, !!pendingSync);
    const next = advanceSyncJob(
        job,
        stage,
        processing.detail ?? processing.phase,
        processing.processed ?? 0,
        processing.total ?? 0
      ),
      key = `${systemId}:${next.stage}:${next.processed}:${next.total}:${next.message}`;
    if (!changeSessionValue(syncCheckpointWriteKey, key)) return;
    activeSyncJobs.set(systemId, next);
    const timer = window.setTimeout(
      () => void persistSyncJob(root, next).catch(() => undefined),
      250
    );
    return () => window.clearTimeout(timer);
  }, [processing, pendingSync, syncCheckpointWriteKey]);
  useEffect(() => {
    const systemId = selected,
      root = rootFor(systemId);
    if (!hydrated || !systemId || !root || sessionState !== 'active') return;
    void readSyncJob(root)
      .then(job => {
        if (!job || !job.recoverable || activeSyncJobs.has(systemId)) return;
        activeSyncJobs.set(systemId, job);
        setSessionMessage(
          current =>
            current ||
            `Prior Sync stopped during ${job.stage}. Run Sync to resume from protected journals.`
        );
      })
      .catch(() => undefined);
  }, [hydrated, selected, sessionState, setSessionMessage]);
}
