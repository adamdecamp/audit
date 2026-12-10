import type { Dispatch, SetStateAction } from 'react';
import { type SessionValue } from './session-runtime.ts';
import { type ReadOnlyRecovery } from '../application/read-only-recovery.ts';
import { type SaveGenerations } from '../application/sync-review-guard.ts';
import {
  type PendingSync,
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
  type StorageVerificationResponse as StorageVerificationResult
} from '../infrastructure/portable-contracts.ts';
import { type AccessMode } from '../lib/session-utils.ts';

/** The operator session's state, as the page keeps it. */
export type SessionState = 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';

/**
 * The page state, setters, refs, and operations that the workflow services split out of page.tsx use. Each
 * service's context picks the members it needs, so a service still declares exactly what it reads from the page.
 */
export type PageContext = {
  accessMode: AccessMode;
  activateReadOnlyRecovery: (
    systemId: string,
    context: string,
    error: unknown,
    message: string,
    healthMessage: string
  ) => Promise<void>;
  applyVerifiedSystemManifest: (systemId: string, value: unknown) => Promise<unknown>;
  effectiveSelected: string;
  failProcessing: (phase: string, detail: string) => void;
  finishProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
  lastActivity: SessionValue<number>;
  mappingRestoreStarted: SessionValue<boolean>;
  offerLegacyWorkspaceRecovery: (
    error: unknown,
    root: StorageRoot,
    logicalSystemId: string,
    context: string
  ) => Promise<boolean>;
  pendingSync: PendingSync | null;
  pendingSyncBySystem: SessionValue<Map<string, PendingSync>>;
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
  recognitionAliases: RecognitionAlias[];
  recordVerificationRecovery: (systemId: string, result: StorageVerificationResult) => void;
  saveGenerations: SaveGenerations;
  sessionId: string;
  sessionState: SessionState;
  setAccessMode: Dispatch<SetStateAction<AccessMode>>;
  setFolderNames: Dispatch<SetStateAction<Record<string, string>>>;
  setOperatorFullName: Dispatch<SetStateAction<string>>;
  setPendingSync: Dispatch<SetStateAction<PendingSync | null>>;
  setReadOnlyRecovery: Dispatch<SetStateAction<ReadOnlyRecovery | null>>;
  setRecognitionAliases: Dispatch<SetStateAction<RecognitionAlias[]>>;
  setSelected: Dispatch<SetStateAction<string>>;
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: Dispatch<SetStateAction<SessionState>>;
  setStorageHealth: Dispatch<SetStateAction<Record<string, StorageHealth>>>;
  setSystems: Dispatch<SetStateAction<SystemRecord[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  startProcessing: (
    title: string,
    phase: string,
    total?: number,
    unit?: string | number,
    legacyUnit?: string
  ) => void;
  storageHealth: Record<string, StorageHealth>;
  syncAbort: SessionValue<AbortController | null>;
  syncInProgress: SessionValue<boolean>;
  syncRunning: boolean;
  systems: SystemRecord[];
  updateHealth: (systemId: string, update: Partial<StorageHealth>) => void;
  updateProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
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
