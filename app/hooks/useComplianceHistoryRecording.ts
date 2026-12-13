'use client';
import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { recordComplianceHistory } from '../application/compliance-trend.ts';
import type { SystemRecord, UserRecord } from '../domain/tracker-models.ts';
import type { SessionState } from '../services/page-context.ts';
import { automaticSaveAllowed, type AccessMode } from '../lib/session-utils.ts';

type ComplianceHistoryInput = {
  accessMode: AccessMode;
  effectiveSelected: string;
  hydrated: boolean;
  sessionState: SessionState;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  syncRunning: boolean;
  system: SystemRecord | undefined;
  users: UserRecord[];
};

/**
 * Manifest v10: while this session may save automatically (Full Access, active, not mid-Sync), record each active
 * user's compliance changes in the selected system. Nothing is written when no state changed.
 */
export function useComplianceHistoryRecording(input: ComplianceHistoryInput) {
  const {
    accessMode,
    effectiveSelected,
    hydrated,
    sessionState,
    setUsers,
    syncRunning,
    system,
    users
  } = input;
  useEffect(() => {
    if (
      !automaticSaveAllowed(hydrated, sessionState, syncRunning, accessMode) ||
      !system ||
      system.archived
    )
      return;
    queueMicrotask(() =>
      setUsers(current => {
        const next = recordComplianceHistory(current, new Set([effectiveSelected]));
        return next === current ? current : [...next];
      })
    );
  }, [users, hydrated, sessionState, syncRunning, accessMode, system, effectiveSelected, setUsers]);
}
