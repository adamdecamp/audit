import type { Dispatch, SetStateAction } from 'react';
import { type SessionValue } from './session-runtime.ts';
import { sha256Hex } from '../application/backup-utils.ts';
import {
  decodeTrackerManifest,
  retiredDemoSystemMessage,
  stripDemoData
} from '../application/manifest-service.ts';
import { readOnlyRecoveryFor } from '../application/read-only-recovery.ts';
import { type StorageRoot } from '../application/tracker-workflow-types.ts';
import { downgradeLauncherSession } from '../infrastructure/launcher-session-client.ts';
import {
  isLegacyWorkspaceRecoveryRequired,
  readLegacyWorkspaceRecovery
} from '../infrastructure/legacy-workspace-recovery.ts';
import {
  type LegacyWorkspaceRecoveryResult,
  type LegacyWorkspaceRecoveryStatus,
  type StorageVerificationResponse as StorageVerificationResult
} from '../infrastructure/portable-contracts.ts';
import { type PageContext } from './page-context.ts';
import {
  appendAudit,
  isPortableRoot,
  reportOperationalError,
  rootFor,
  trackerWindow
} from './storage-session.ts';
import { readManifestAfterStorageSettles, releaseLease } from './system-storage.ts';

/** A stale legacy local workspace waiting for the operator to preserve or reset it. */
export type LegacyRecovery = {
  storageId: string;
  logicalSystemId: string;
  status: LegacyWorkspaceRecoveryStatus;
};

/** What storage recovery uses from the page: its current state, setters, refs, and storage health update. */
export type StorageRecoveryContext = Pick<
  PageContext,
  | 'lastActivity'
  | 'saveGenerations'
  | 'sessionId'
  | 'setAccessMode'
  | 'setReadOnlyRecovery'
  | 'setRecognitionAliases'
  | 'setSelected'
  | 'setSessionMessage'
  | 'setSessionState'
  | 'setSystems'
  | 'setUsers'
  | 'updateHealth'
> & {
  committedStateHashes: SessionValue<Map<string, string>>;
  legacyRecovery: LegacyRecovery | null;
  setLegacyRecovery: Dispatch<SetStateAction<LegacyRecovery | null>>;
};

/**
 * Read-Only recovery, guided legacy workspace recovery, and loading a verified shared database. The page calls this
 * on every render, so each function sees that render's state, as it did when these were declared inside the page
 * component.
 */
export function createStorageRecoverySession(context: StorageRecoveryContext) {
  const {
    committedStateHashes,
    lastActivity,
    legacyRecovery,
    saveGenerations,
    sessionId,
    setAccessMode,
    setLegacyRecovery,
    setReadOnlyRecovery,
    setRecognitionAliases,
    setSelected,
    setSessionMessage,
    setSessionState,
    setSystems,
    setUsers,
    updateHealth
  } = context;
  function offerReadOnlyRecovery(context: string, error: unknown, systemId: string) {
    const recovery = readOnlyRecoveryFor(systemId, context, error),
      root = rootFor(systemId);
    setReadOnlyRecovery(
      root && isPortableRoot(root) ? recovery : { ...recovery, backupRestoreAvailable: false }
    );
  }
  async function activateReadOnlyRecovery(
    systemId: string,
    context: string,
    error: unknown,
    message: string,
    healthMessage: string
  ) {
    await downgradeLauncherSession().catch(() => undefined);
    trackerWindow().__trackerAccessMode = 'read-only';
    setAccessMode('read-only');
    lastActivity.current = Date.now();
    setSessionState('active');
    setSessionMessage(message);
    updateHealth(systemId, { status: 'error', message: healthMessage });
    offerReadOnlyRecovery(context, error, systemId);
  }
  async function offerLegacyWorkspaceRecovery(
    error: unknown,
    root: StorageRoot,
    logicalSystemId: string,
    context: string
  ) {
    if (!isPortableRoot(root) || !isLegacyWorkspaceRecoveryRequired(error)) return false;
    try {
      const status = await readLegacyWorkspaceRecovery(root.systemId, logicalSystemId);
      if (!status.required) return false;
      setLegacyRecovery({ storageId: root.systemId, logicalSystemId, status });
      lastActivity.current = Date.now();
      setSessionState('active');
      setSessionMessage('Full Access is paused until the legacy workspace is preserved or reset.');
      updateHealth(logicalSystemId, {
        status: 'error',
        message:
          'A stale legacy local workspace requires guided recovery before editing can continue.'
      });
      await reportOperationalError(context, error, logicalSystemId, { audit: false });
      return true;
    } catch {
      return false;
    }
  }
  async function completeLegacyWorkspaceRecovery(result: LegacyWorkspaceRecoveryResult) {
    const systemId = legacyRecovery?.logicalSystemId;
    if (!systemId) return;
    if (result.manifest) await applyVerifiedSystemManifest(systemId, result.manifest);
    recordVerificationRecovery(systemId, result);
    setLegacyRecovery(null);
    lastActivity.current = Date.now();
    setSessionState('active');
    setSessionMessage(
      `Legacy workspace recovery completed. The stale workspace and review package remain preserved locally; Full Access now uses the newest verified shared master.`
    );
    updateHealth(systemId, {
      status: 'healthy',
      lastSaved: result.saved,
      lastBackup: result.backup,
      message:
        'Legacy workspace recovery completed and the fresh protected local workspace passed integrity verification.'
    });
  }
  async function continueReadOnlyAfterLegacyRecovery() {
    const context = legacyRecovery;
    if (!context) return;
    const root = rootFor(context.logicalSystemId);
    if (root) {
      try {
        const shared = await readManifestAfterStorageSettles(root);
        if (shared) await applyVerifiedSystemManifest(context.logicalSystemId, shared);
      } catch {}
      await releaseLease(root, sessionId).catch(() => undefined);
    }
    await downgradeLauncherSession();
    trackerWindow().__trackerAccessMode = 'read-only';
    setAccessMode('read-only');
    setLegacyRecovery(null);
    lastActivity.current = Date.now();
    setSessionState('active');
    setSessionMessage(
      'The stale protected local workspace remains preserved. Read-Only Access is active; no shared data was changed.'
    );
  }
  function recordVerificationRecovery(systemId: string, result: StorageVerificationResult) {
    if (result.backupRecoveryWarning)
      void reportOperationalError(
        'Storage verification recovered from an invalid or incomplete backup snapshot.',
        new Error(result.backupRecoveryWarning),
        systemId,
        { audit: false }
      );
    if (result.workspaceRebased)
      void appendAudit(
        'CROSS-COMPUTER WORKSPACE RECONCILIATION: non-conflicting local changes were rebased onto the latest verified shared master before Full Access opened',
        systemId
      );
  }
  async function applyVerifiedSystemManifest(systemId: string, value: unknown) {
    const normalized = decodeTrackerManifest(value);
    if (!normalized || normalized.systems.length !== 1 || normalized.systems[0]?.id !== systemId)
      throw new Error(
        'The verified shared database is invalid or belongs to another information system.'
      );
    const clean = stripDemoData(normalized),
      stored = clean.systems[0];
    // stripDemoData removes a system that matches the retired demonstration data.
    if (!stored) throw new Error(retiredDemoSystemMessage);
    const systemUsers = clean.users.filter(user => user.systemId === systemId),
      systemAliases = clean.recognitionAliases.filter(alias => alias.systemId === systemId),
      stateHash = await sha256Hex(
        JSON.stringify({ systems: [stored], users: systemUsers, recognitionAliases: systemAliases })
      );
    if (committedStateHashes.current.get(systemId) !== stateHash) saveGenerations.advance(systemId);
    committedStateHashes.current.set(systemId, stateHash);
    setSystems(current => [...current.filter(item => item.id !== systemId), stored]);
    setUsers(current => [...current.filter(user => user.systemId !== systemId), ...systemUsers]);
    setRecognitionAliases(current => [
      ...current.filter(alias => alias.systemId !== systemId),
      ...systemAliases
    ]);
    setSelected(systemId);
    return { system: stored, users: systemUsers };
  }
  return {
    activateReadOnlyRecovery,
    offerLegacyWorkspaceRecovery,
    completeLegacyWorkspaceRecovery,
    continueReadOnlyAfterLegacyRecovery,
    recordVerificationRecovery,
    applyVerifiedSystemManifest
  };
}
