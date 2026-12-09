import { type Dispatch, type SetStateAction, type RefObject } from 'react';
import {
  type StorageRoot,
  type CachedMapping,
  type PortableRoot,
  type StorageHealth
} from '../application/tracker-workflow-types.ts';
import {
  type LastLogonRecord,
  type StorageVerificationResponse,
  decodeCachedMappingResponse
} from '../infrastructure/portable-contracts.ts';
import { type AccessMode } from '../lib/session-utils.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import {
  acquireLease,
  appendAudit,
  leaseHolderMessage,
  reportOperationalError,
  rootFor,
  systemRoots,
  trackerWindow
} from './storage-session.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { decodeTrackerManifest, stripDemoData } from '../application/manifest-service.ts';
import { emptyLastLogonRecord } from '../application/last-logon-utils.ts';
import {
  flushPendingErrorReports,
  readLastLogon,
  readManifestAfterStorageSettles,
  releaseLease,
  verifyMappedStorageHealth,
  warnAuditFailure
} from './system-storage.ts';
import { launcherHeaders } from '../infrastructure/launcher-session-client.ts';
import { organizationFolderNames } from './evidence-storage.ts';
import { verificationSessionNotice } from '../application/storage-verification.ts';

// The body of the page's startup effect that restores the mapped workspace, split out of page-effects.ts. The effect,
// its dependency list, and the comments on why stay in app/page.tsx; it calls this with what it uses.

/** What restoreMappedWorkspace uses from the page. */
export type MappedWorkspaceContext = {
  accessMode: AccessMode;
  activateReadOnlyRecovery: (
    systemId: string,
    context: string,
    error: unknown,
    message: string,
    healthMessage: string
  ) => Promise<void>;
  applyVerifiedSystemManifest: (
    systemId: string,
    value: unknown
  ) => Promise<{ system: SystemRecord; users: UserRecord[] }>;
  hydrated: boolean;
  lastActivity: RefObject<number>;
  mappingRestoreStarted: RefObject<boolean>;
  offerLegacyWorkspaceRecovery: (
    error: unknown,
    root: StorageRoot,
    logicalSystemId: string,
    context: string
  ) => Promise<boolean>;
  presentLastLogon: (
    record: LastLogonRecord | undefined,
    systemId: string,
    availableSystems?: { id: string; name: string }[]
  ) => void;
  recordVerificationRecovery: (systemId: string, result: StorageVerificationResponse) => void;
  sessionId: string;
  setFolderNames: Dispatch<SetStateAction<Record<string, string>>>;
  setRecognitionAliases: Dispatch<SetStateAction<RecognitionAlias[]>>;
  setSelected: Dispatch<SetStateAction<string>>;
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: Dispatch<
    SetStateAction<'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked'>
  >;
  setStorageHealth: Dispatch<SetStateAction<Record<string, StorageHealth>>>;
  setSyncOrganizations: Dispatch<SetStateAction<string[]>>;
  setSystems: Dispatch<SetStateAction<SystemRecord[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  updateHealth: (systemId: string, update: Partial<StorageHealth>) => void;
};

/**
 * Once after hydration: restores the mapped workspace and its records. Sync stays an explicit operator action,
 * and Full Access is activated only after the startup health check passes.
 */
export function restoreMappedWorkspace(context: MappedWorkspaceContext) {
  const {
    accessMode,
    activateReadOnlyRecovery,
    applyVerifiedSystemManifest,
    hydrated,
    lastActivity,
    mappingRestoreStarted,
    offerLegacyWorkspaceRecovery,
    presentLastLogon,
    recordVerificationRecovery,
    sessionId,
    setFolderNames,
    setRecognitionAliases,
    setSelected,
    setSessionMessage,
    setSessionState,
    setStorageHealth,
    setSyncOrganizations,
    setSystems,
    setUsers,
    updateHealth
  } = context;
  if (
    !hydrated ||
    accessMode === 'unselected' ||
    !trackerWindow().__portableHost ||
    mappingRestoreStarted.current
  )
    return;
  mappingRestoreStarted.current = true;
  void (async () => {
    const headers = launcherHeaders();
    const readMappings = async (localOnly: boolean) => {
      const response = await fetch(
        `/api/mappings?mode=${encodeURIComponent(accessMode)}${localOnly ? '&local=1' : ''}`,
        { credentials: 'same-origin', cache: 'no-store', headers }
      );
      if (!response.ok)
        throw new Error(
          localOnly
            ? 'The protected local cache could not be read.'
            : 'Saved folder mappings could not be read.'
        );
      return decodeJsonResponse(
        response,
        'Saved mappings',
        decodeCachedMappingResponse,
        100 * 1024 * 1024
      );
    };
    const applyMappings = (cached: { lastSystemId?: string; mappings?: CachedMapping[] }) => {
      const nextSystems: SystemRecord[] = [],
        nextUsers: UserRecord[] = [],
        nextAliases: RecognitionAlias[] = [],
        names: Record<string, string> = {};
      for (const mapping of cached.mappings ?? []) {
        const normalized = decodeTrackerManifest(mapping.manifest);
        if (
          !normalized ||
          normalized.systems.length !== 1 ||
          normalized.systems[0].id !== mapping.systemId
        )
          continue;
        const clean = stripDemoData(normalized),
          stored = clean.systems[0];
        if (!stored) continue;
        nextSystems.push(stored);
        nextUsers.push(...clean.users.filter(user => user.systemId === stored.id));
        nextAliases.push(...clean.recognitionAliases.filter(alias => alias.systemId === stored.id));
        const root: PortableRoot = {
          kind: 'portable',
          systemId: mapping.storageId,
          name: mapping.folderName
        };
        systemRoots().set(stored.id, root);
        names[stored.id] = mapping.folderName;
      }
      if (!nextSystems.length) return null;
      const target = nextSystems.some(
        system => system.id === cached.lastSystemId && !system.archived
      )
        ? cached.lastSystemId!
        : (nextSystems.find(system => !system.archived)?.id ?? '');
      setSystems(nextSystems);
      setUsers(nextUsers);
      setRecognitionAliases(nextAliases);
      setFolderNames(names);
      setSelected(target);
      if (target) {
        trackerWindow().__activeSystemId = target;
        void flushPendingErrorReports(target);
      }
      return {
        nextSystems,
        target,
        root: target ? rootFor(target) : undefined,
        cachedAtUtc: (cached.mappings ?? [])
          .map(item => item.cachedAtUtc)
          .filter(Boolean)
          .sort()
          .at(-1)
      };
    };
    let localResult: ReturnType<typeof applyMappings> = null,
      restoredFromShared = false;
    try {
      localResult = applyMappings(await readMappings(true));
      if (localResult?.target) {
        setSessionState(accessMode === 'read-only' ? 'active' : 'starting');
        lastActivity.current = Date.now();
        setSessionMessage(
          accessMode === 'read-only'
            ? 'Protected cached status is available while the selected shared database refreshes in the background.'
            : 'Showing the protected local read cache while the selected shared folder is verified…'
        );
        setStorageHealth(
          Object.fromEntries(
            localResult.nextSystems.map(item => [
              item.id,
              {
                status: 'checking',
                message: `Protected local cache loaded${localResult?.cachedAtUtc ? ` from ${localResult.cachedAtUtc}` : ''}; only the selected shared database will be read.`
              }
            ])
          )
        );
      }
    } catch {
      /* A missing local cache is normal on first use. */
    }
    try {
      // The protected cache identifies the active mapping without touching every saved
      // share. Only a first-time workstation falls back to the all-mapping bootstrap.
      const restored = localResult ?? applyMappings(await readMappings(false));
      restoredFromShared = !localResult;
      if (!restored?.target || !restored.root) {
        if (localResult?.target) {
          await activateReadOnlyRecovery(
            localResult.target,
            'Saved shared-folder restoration failed.',
            new Error('The shared folder is unavailable.'),
            'The shared folder is unavailable. Protected cached status is available in Read-Only mode.',
            'Showing protected cached status; shared verification is unavailable.'
          );
        }
        return;
      }
      const { target, root } = restored;
      setSyncOrganizations(await organizationFolderNames(root));
      if (accessMode === 'read-only') {
        try {
          if (!restoredFromShared) {
            const shared = await readManifestAfterStorageSettles(root);
            if (shared) await applyVerifiedSystemManifest(target, shared);
          }
          presentLastLogon(await readLastLogon(root), target, restored.nextSystems);
          lastActivity.current = Date.now();
          setSessionState('active');
          setSessionMessage('');
          setStorageHealth(current => ({
            ...current,
            [target]: {
              status: 'healthy',
              message:
                'Read-Only status refreshed from the selected shared database; unrelated system folders were not opened.'
            }
          }));
          warnAuditFailure(
            await appendAudit(
              'READ-ONLY SESSION START: selected saved folder mapping restored and refreshed',
              target
            )
          );
        } catch (error) {
          if (!localResult) throw error;
          const reported = await reportOperationalError(
            'Read-Only shared database refresh failed.',
            error,
            target,
            { audit: false, fallback: 'Shared refresh failed.' }
          );
          setSessionState('active');
          setSessionMessage(
            `Protected cached status remains available in Read-Only mode. ${reported.message}`
          );
          updateHealth(target, {
            status: 'error',
            message:
              'Showing protected cached status; select Try to Reconnect when the shared folder is responsive.'
          });
        }
        return;
      }
      const startupLease = await acquireLease(root, sessionId);
      if (!startupLease.acquired) {
        const holder = leaseHolderMessage(startupLease),
          error = new SessionLeaseLostError(holder);
        presentLastLogon(
          await readLastLogon(root).catch(() => emptyLastLogonRecord()),
          target,
          restored.nextSystems
        );
        await activateReadOnlyRecovery(
          target,
          'Full Access editor lease acquisition failed.',
          error,
          `${holder} Protected cached status remains available in Read-Only mode.`,
          `${holder} Protected Read-Only status remains available.`
        );
        warnAuditFailure(
          await appendAudit(
            'READ-ONLY SESSION START: Full Access was requested, but another operator owns the exclusive editor lease',
            target
          )
        );
        return;
      }
      try {
        updateHealth(target, {
          status: 'checking',
          message:
            'Running one combined database, backup, and audit integrity verification for the selected system…'
        });
        const verification = await verifyMappedStorageHealth(root, target, true, true);
        if (verification.manifest) await applyVerifiedSystemManifest(target, verification.manifest);
        recordVerificationRecovery(target, verification);
        presentLastLogon(verification.lastLogon, target, restored.nextSystems);
        lastActivity.current = Date.now();
        setSessionState('active');
        setSessionMessage(verificationSessionNotice(verification));
        setStorageHealth(current => ({
          ...current,
          [target]: {
            status: 'healthy',
            lastSaved: verification.saved,
            lastBackup: verification.backup,
            message: `Startup health verified the selected live database checksum, ${verification.filename}, and ${verification.auditEntries} audit entries without a duplicate database read${verification.checksumInitialized ? ' and established the legacy database checksum baseline' : ''}.${verification.backupRecoveryWarning ? ` ${verification.backupRecoveryWarning}` : ''}`
          }
        }));
        warnAuditFailure(
          await appendAudit(
            `FULL ACCESS SESSION START: startup health verified; manifest SHA-256 ${verification.manifestSha256}; selected saved folder mapping restored`,
            target
          )
        );
      } catch (error) {
        if (
          await offerLegacyWorkspaceRecovery(
            error,
            root,
            target,
            'Startup storage verification failed.'
          )
        )
          return;
        await releaseLease(root, sessionId);
        const reported = await reportOperationalError(
          'Startup storage verification failed.',
          error,
          target,
          { audit: false }
        );
        await activateReadOnlyRecovery(
          target,
          'Startup storage verification failed.',
          error,
          `Full Access was not opened because startup integrity verification failed. Read-Only Access remains available. ${reported.message}`,
          reported.detail
        );
      }
    } catch (error) {
      if (localResult?.target) {
        const reported = await reportOperationalError(
          'Shared storage verification failed.',
          error,
          localResult.target,
          { audit: false }
        );
        await activateReadOnlyRecovery(
          localResult.target,
          'Shared storage verification failed.',
          error,
          `The shared folder could not be verified. Protected cached status is available in Read-Only mode. ${reported.message}`,
          reported.detail
        );
        return;
      }
      const reported = await reportOperationalError(
        'Saved folder mapping restoration failed.',
        error
      );
      setSessionMessage(reported.message);
    }
  })();
}
