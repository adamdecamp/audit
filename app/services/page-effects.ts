import { type Dispatch, type SetStateAction, type RefObject } from 'react';
import { type PendingSync } from '../application/tracker-workflow-types.ts';
import {
  type ColorSchemeChoice,
  colorSchemeStorageKey,
  parseColorSchemeChoice
} from '../lib/color-schemes.ts';
import { rootFor, trackerWindow } from './storage-session.ts';
import { directoryPageSize } from '../lib/pagination-utils.ts';
import { persistSyncJob, readSyncJob } from './system-storage.ts';
import { activeSyncJobs } from './sync-session.ts';
import { advanceSyncJob, syncStageForProgress } from '../application/sync-job-state.ts';

import type { ProcessingStatus } from '../components/ProcessingPanel.tsx';
// The bodies of the page's longer effects. Each effect, its dependency list, and the comments on why stay in app/page.tsx; it calls one of these with what it uses, built when it runs.

/** What loadSavedPreferences uses from the page. */
export type SavedPreferencesContext = {
  directoryColumns: readonly [
    readonly ['SAAR', 'SAAR'],
    readonly ['DoD Cyber', 'DoD Cyber Cert'],
    readonly ['User Agreement', 'User Agreement'],
    readonly ['8140 Memo', '8140 Cert Memo'],
    readonly ['PRIV Training', 'Privileged User Training Cert'],
    readonly ['DTA Training', 'DTA Training']
  ];
  directoryPreferencesKey: 'audit-directory-preferences-v1';
  directoryPreferencesLoaded: RefObject<boolean>;
  setAccountFilter: Dispatch<SetStateAction<string>>;
  setAffiliationFilter: Dispatch<SetStateAction<string>>;
  setArtifactFilter: Dispatch<SetStateAction<string>>;
  setColorScheme: Dispatch<SetStateAction<ColorSchemeChoice>>;
  setDark: Dispatch<SetStateAction<boolean>>;
  setDirectoryRowsPerPage: Dispatch<SetStateAction<number>>;
  setEmailFilter: Dispatch<SetStateAction<string>>;
  setHydrated: Dispatch<SetStateAction<boolean>>;
  setOrgFilter: Dispatch<SetStateAction<string>>;
  setPrivTypeFilter: Dispatch<SetStateAction<string>>;
  setRoleFilter: Dispatch<SetStateAction<string>>;
  setSaarFilter: Dispatch<SetStateAction<string>>;
  setStatusFilter: Dispatch<SetStateAction<string>>;
  setVisibleColumnKinds: Dispatch<SetStateAction<string[]>>;
};

/**
 * Once after the first render: drops the retired browser store and applies the saved dark mode, color scheme,
 * and directory filters and columns, then marks the page hydrated.
 */
export function loadSavedPreferences(context: SavedPreferencesContext) {
  const {
    directoryColumns,
    directoryPreferencesKey,
    directoryPreferencesLoaded,
    setAccountFilter,
    setAffiliationFilter,
    setArtifactFilter,
    setColorScheme,
    setDark,
    setDirectoryRowsPerPage,
    setEmailFilter,
    setHydrated,
    setOrgFilter,
    setPrivTypeFilter,
    setRoleFilter,
    setSaarFilter,
    setStatusFilter,
    setVisibleColumnKinds
  } = context;
  queueMicrotask(() => {
    try {
      localStorage.removeItem('isut-data-v2');
      setDark(localStorage.getItem('isut-theme') === 'dark');
      setColorScheme(parseColorSchemeChoice(localStorage.getItem(colorSchemeStorageKey)));
      const raw = localStorage.getItem(directoryPreferencesKey);
      if (raw) {
        const value = JSON.parse(raw) as Record<string, unknown>,
          text = (key: string, fallback: string) =>
            typeof value[key] === 'string' && String(value[key]).length <= 400
              ? String(value[key])
              : fallback;
        setAccountFilter(text('accountFilter', 'Active users'));
        setEmailFilter(text('emailFilter', 'All email statuses'));
        setSaarFilter(text('saarFilter', 'All SAAR statuses'));
        setOrgFilter(text('orgFilter', 'All organizations'));
        setAffiliationFilter(text('affiliationFilter', 'All affiliated organizations'));
        setRoleFilter(text('roleFilter', 'All roles'));
        setPrivTypeFilter(text('privTypeFilter', 'All privileged user types'));
        setStatusFilter(text('statusFilter', 'All statuses'));
        setArtifactFilter(text('artifactFilter', 'All artifacts'));
        setDirectoryRowsPerPage(directoryPageSize(Number(value.rowsPerPage)));
        const allowed = new Set<string>(directoryColumns.map(([, kind]) => kind)),
          columns = Array.isArray(value.visibleColumnKinds)
            ? value.visibleColumnKinds.filter(
                (item): item is string => typeof item === 'string' && allowed.has(item)
              )
            : [];
        if (columns.length) setVisibleColumnKinds(Array.from(new Set(columns)));
      }
    } catch {}
    directoryPreferencesLoaded.current = true;
    setHydrated(true);
  });
}

/** What checkpointSyncJob uses from the page. */
export type SyncJobCheckpointContext = {
  pendingSync: PendingSync | null;
  processing: ProcessingStatus | null;
  syncCheckpointWriteKey: RefObject<string>;
};

/**
 * Saves the running Sync's progress to its job journal, at most once per change and a quarter second after it,
 * so an interrupted Sync can resume. Returns the cleanup that cancels a pending save.
 */
export function checkpointSyncJob(context: SyncJobCheckpointContext) {
  const { pendingSync, processing, syncCheckpointWriteKey } = context;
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
  if (key === syncCheckpointWriteKey.current) return;
  syncCheckpointWriteKey.current = key;
  activeSyncJobs.set(systemId, next);
  const timer = window.setTimeout(
    () => void persistSyncJob(root, next).catch(() => undefined),
    250
  );
  return () => window.clearTimeout(timer);
}

/** What offerSyncJobResume uses from the page. */
export type SyncJobResumeContext = {
  hydrated: boolean;
  selected: string;
  sessionState: 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';
  setSessionMessage: Dispatch<SetStateAction<string>>;
};

/**
 * When a system becomes active, picks up a recoverable Sync job it left behind and tells the operator
 * that running Sync resumes it.
 */
export function offerSyncJobResume(context: SyncJobResumeContext) {
  const { hydrated, selected, sessionState, setSessionMessage } = context;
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
}

/** What listenForShutdownRequests uses from the page. */
export type ShutdownRequestContext = {
  prepareShutdown: (reason: string) => Promise<void>;
};

/**
 * Prepares the shutdown when the launcher asks for one or the browser window closes.
 * Returns the cleanup that removes both listeners.
 */
export function listenForShutdownRequests(context: ShutdownRequestContext) {
  const { prepareShutdown } = context;
  const requested = (event: Event) => {
      event.preventDefault();
      void prepareShutdown((event as CustomEvent<{ reason?: string }>).detail?.reason || 'idle');
    },
    closing = () => {
      void prepareShutdown('browser window closed');
    };
  window.addEventListener('tracker-shutdown-request', requested);
  window.addEventListener('pagehide', closing);
  return () => {
    window.removeEventListener('tracker-shutdown-request', requested);
    window.removeEventListener('pagehide', closing);
  };
}
