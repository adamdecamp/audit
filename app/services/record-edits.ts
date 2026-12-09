import type { Dispatch, SetStateAction, RefObject } from 'react';
import { type AccessMode } from '../lib/session-utils.ts';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import {
  type PendingSync,
  type StorageHealth,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import type { StorageVerificationResponse } from '../infrastructure/portable-contracts.ts';
import { type PublishResponse } from '../infrastructure/portable-contracts.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import {
  acquireLease,
  appendAudit,
  appendAudits,
  isPortableRoot,
  leaseHolderMessage,
  portableRequest,
  reportOperationalError,
  rootFor,
  systemRoots,
  trackerWindow
} from './storage-session.ts';
import {
  addedCustomTypes,
  customCodeInsideBuiltInName,
  customTypeConflict,
  decodeRequirementPolicy,
  otherSystemCustomTypes,
  sameRequirementPolicy
} from '../domain/requirement-policy.ts';
import { isValidTimeZone } from '../lib/compliance-time-zone.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import {
  readManifestAfterStorageSettles,
  releaseLease,
  verifyMappedStorageHealth,
  warnAuditFailure
} from './system-storage.ts';
import { systemEditAuditEntries, systemEditIsUnchanged } from '../application/system-edit.ts';
import { createUserRecordEdits } from './record-user-edits.ts';

/** What the user and system edits use from the page: its current state, setters, refs, and page operations. */
export type RecordEditsContext = {
  accessMode: AccessMode;
  activateReadOnlyRecovery: (
    systemId: string,
    context: string,
    error: unknown,
    message: string,
    healthMessage: string
  ) => Promise<void>;
  activeUser: UserRecord | null;
  applyVerifiedSystemManifest: (
    systemId: string,
    value: unknown
  ) => Promise<{ system: SystemRecord; users: UserRecord[] }>;
  lastActivity: RefObject<number>;
  offerLegacyWorkspaceRecovery: (
    error: unknown,
    root: StorageRoot,
    logicalSystemId: string,
    context: string
  ) => Promise<boolean>;
  pendingSync: PendingSync | null;
  pendingSyncBySystem: RefObject<Map<string, PendingSync>>;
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
  recordVerificationRecovery: (systemId: string, result: StorageVerificationResponse) => void;
  resetFilters: () => void;
  sessionId: string;
  sessionState: 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';
  setActiveUser: Dispatch<SetStateAction<UserRecord | null>>;
  setFolderNames: Dispatch<SetStateAction<Record<string, string>>>;
  setModal: (modal: null) => void;
  setPendingSync: Dispatch<SetStateAction<PendingSync | null>>;
  setSelected: Dispatch<SetStateAction<string>>;
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: (state: 'unmapped' | 'active' | 'blocked') => void;
  setStorageHealth: Dispatch<SetStateAction<Record<string, StorageHealth>>>;
  setSystems: Dispatch<SetStateAction<SystemRecord[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  syncAbort: RefObject<AbortController | null>;
  syncInProgress: RefObject<boolean>;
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
 * User and information system edits: saving, editing and deleting users, selecting, updating and deleting systems,
 * and individual notification drafts. The page calls this on every render, after the workspace session these use,
 * so each function sees that render's state, as it did when these were declared inside the page component.
 */
export function createRecordEdits(context: RecordEditsContext) {
  const {
    accessMode,
    activateReadOnlyRecovery,
    applyVerifiedSystemManifest,
    lastActivity,
    offerLegacyWorkspaceRecovery,
    pendingSync,
    pendingSyncBySystem,
    publishSystemWorkspace,
    recordVerificationRecovery,
    resetFilters,
    sessionId,
    sessionState,
    setFolderNames,
    setPendingSync,
    setSelected,
    setSessionMessage,
    setSessionState,
    setStorageHealth,
    setSystems,
    setUsers,
    syncAbort,
    systems,
    updateHealth,
    users,
    writeSystemManifest
  } = context;
  const {
    recordNotificationDraft,
    prepareIndividualNotificationDraft,
    saveUser,
    editUserInformation,
    deleteUserRecord
  } = createUserRecordEdits(context);

  async function selectInformationSystem(systemId: string) {
    if (syncAbort.current) {
      notify('Stop the current Sync before changing information systems.', 'warning');
      return;
    }
    const readOnly = accessMode === 'read-only',
      previous = trackerWindow().__activeSystemId;
    let downgraded = false;
    if (previous && previous !== systemId) {
      const previousRoot = rootFor(previous);
      if (previousRoot && sessionState === 'active') {
        try {
          if (readOnly)
            warnAuditFailure(
              await appendAudit(
                `READ-ONLY SESSION SWITCH: leaving system ${systems.find(item => item.id === previous)?.name ?? previous}`,
                previous
              )
            );
          else {
            await publishSystemWorkspace(previousRoot, previous, systems, users);
            warnAuditFailure(
              await appendAudit(
                `FULL ACCESS SYSTEM SWITCH: local workspace published before leaving system ${systems.find(item => item.id === previous)?.name ?? previous}`,
                previous
              )
            );
            await releaseLease(previousRoot, sessionId);
          }
        } catch (error) {
          const reported = await reportOperationalError(
            'Information system switch failed while publishing and releasing the current system.',
            error,
            previous
          );
          setSessionMessage(reported.message);
          setSessionState('blocked');
          return;
        }
      }
    }
    setSelected(systemId);
    setPendingSync(pendingSyncBySystem.current.get(systemId) ?? null);
    trackerWindow().__activeSystemId = systemId;
    resetFilters();
    const root = rootFor(systemId);
    if (!root) {
      setSessionState('unmapped');
      setSessionMessage('');
      return;
    }
    try {
      if (!readOnly) {
        const lease = await acquireLease(root, sessionId);
        if (!lease.acquired) throw new SessionLeaseLostError(leaseHolderMessage(lease));
      }
      if (readOnly) {
        const shared = await readManifestAfterStorageSettles(root);
        if (shared?.systems.length === 1) {
          const stored = shared.systems[0];
          setSystems(current => [...current.filter(item => item.id !== stored.id), stored]);
          setUsers(current => [
            ...current.filter(user => user.systemId !== stored.id),
            ...shared.users
          ]);
        }
        warnAuditFailure(
          await appendAudit(
            `READ-ONLY SESSION VIEW: system ${systems.find(item => item.id === systemId)?.name ?? systemId}`,
            systemId
          )
        );
        updateHealth(systemId, {
          status: 'healthy',
          message: 'Read-Only access is active. Status lookup and evidence viewing are available.'
        });
      } else {
        try {
          updateHealth(systemId, {
            status: 'checking',
            message: 'Running required startup integrity verification…'
          });
          const verification = await verifyMappedStorageHealth(root, systemId, true, true);
          if (verification.manifest)
            await applyVerifiedSystemManifest(systemId, verification.manifest);
          recordVerificationRecovery(systemId, verification);
          updateHealth(systemId, {
            status: 'healthy',
            lastSaved: verification.saved,
            lastBackup: verification.backup,
            message: `Startup health verified the live database checksum, ${verification.filename}, and ${verification.auditEntries} audit entries without a duplicate database read.${verification.backupRecoveryWarning ? ` ${verification.backupRecoveryWarning}` : ''}`
          });
          warnAuditFailure(
            await appendAudit(
              `FULL ACCESS SYSTEM SWITCH: startup health verified; manifest SHA-256 ${verification.manifestSha256}`,
              systemId
            )
          );
        } catch (error) {
          if (
            await offerLegacyWorkspaceRecovery(
              error,
              root,
              systemId,
              'System-switch startup storage verification failed.'
            )
          )
            return;
          await releaseLease(root, sessionId);
          downgraded = true;
          const reported = await reportOperationalError(
            'System-switch startup storage verification failed.',
            error,
            systemId,
            { audit: false }
          );
          await activateReadOnlyRecovery(
            systemId,
            'System-switch startup storage verification failed.',
            error,
            `Full Access was not opened because startup integrity verification failed. Read-Only Access remains available. ${reported.message}`,
            reported.detail
          );
        }
      }
      lastActivity.current = Date.now();
      setSessionState('active');
      if (!downgraded) setSessionMessage('');
    } catch (error) {
      const reported = await reportOperationalError(
        'Information system switch failed.',
        error,
        systemId,
        { audit: false }
      );
      setSessionState('blocked');
      setSessionMessage(reported.message);
    }
  }

  /** Saves an edited information system; false when nothing changed, so the caller can say there was nothing to save. */
  async function updateInformationSystem(next: SystemRecord): Promise<boolean> {
    const previous = systems.find(item => item.id === next.id),
      name = oneLine(next.name),
      type = oneLine(next.type),
      organization = oneLine(next.organization);
    if (!previous) throw new Error('The selected information system no longer exists.');
    if (!name || name.length > 200 || !type || type.length > 200 || organization.length > 200)
      throw new Error(
        'System Name and System Type are required and must be 200 characters or fewer.'
      );
    const timeZone = next.timeZone ?? previous.timeZone;
    if (timeZone !== undefined && !isValidTimeZone(timeZone))
      throw new Error('Choose a valid time zone for this information system.');
    const organizationContacts = next.organizationContacts ?? previous.organizationContacts,
      updated: SystemRecord = {
        ...previous,
        name,
        type,
        organization,
        archived: next.archived,
        ...(timeZone !== undefined ? { timeZone } : {}),
        ...(organizationContacts ? { organizationContacts } : {})
      };
    // A policy equal to the built-in rules is not stored, so the database only records what a system changed.
    const policyInput = Object.hasOwn(next, 'requirementPolicy')
        ? next.requirementPolicy
        : previous.requirementPolicy,
      requirementPolicy =
        policyInput === undefined ? undefined : decodeRequirementPolicy(policyInput);
    if (policyInput !== undefined && !requirementPolicy)
      throw new Error(
        'The evidence requirements are not valid. The SAAR must stay required for every user, and each renewal period must be 1 to 120 months.'
      );
    const typeConflict = customTypeConflict(
      addedCustomTypes(requirementPolicy, previous.requirementPolicy),
      otherSystemCustomTypes(systems, next.id)
    );
    if (typeConflict) throw new Error(typeConflict);
    // A code already saved is kept so the system still saves; a new or changed code must not be part of a built-in name.
    const savedCodes = new Set(
        (previous.requirementPolicy?.customTypes ?? []).map(
          type => `${type.name}\u0001${type.code}`
        )
      ),
      codeProblem = (requirementPolicy?.customTypes ?? [])
        .filter(type => !savedCodes.has(`${type.name}\u0001${type.code}`))
        .map(type => customCodeInsideBuiltInName(type.code))
        .find(Boolean);
    if (codeProblem) throw new Error(codeProblem);
    if (requirementPolicy && !sameRequirementPolicy(requirementPolicy, undefined))
      updated.requirementPolicy = requirementPolicy;
    else delete updated.requirementPolicy;
    if (systemEditIsUnchanged(previous, updated)) return false;
    const root = rootFor(next.id);
    if (root && trackerWindow().__activeSystemId !== next.id)
      throw new Error(
        'Select this information system on the main page before editing its mapped record. This preserves the one-editor lock and verified backup.'
      );
    const nextSystems = systems.map(item => (item.id === updated.id ? updated : item));
    if (root) {
      await writeSystemManifest(root, updated.id, nextSystems, users);
      warnAuditFailure(await appendAudits(systemEditAuditEntries(previous, updated), updated.id));
    }
    setSystems(nextSystems);
    return true;
  }

  async function deleteInformationSystem(systemId: string) {
    const deleted = systems.find(item => item.id === systemId);
    if (!deleted) throw new Error('The selected information system no longer exists.');
    const root = rootFor(systemId),
      activeSystemId = trackerWindow().__activeSystemId;
    if (root && activeSystemId !== systemId)
      throw new Error(
        'Select this information system on the main page before deleting its mapped registration. This preserves the one-editor lock and final verified backup.'
      );
    if (root) {
      await writeSystemManifest(root, systemId, systems, users);
      warnAuditFailure(
        await appendAudit(
          `DELETE SYSTEM REGISTRATION: ${deleted.name}; ${users.filter(user => user.systemId === systemId).length} linked user records detached; shared folder and evidence retained for recovery`,
          systemId
        )
      );
      if (accessMode === 'full') await releaseLease(root, sessionId);
      if (isPortableRoot(root)) await portableRequest(root, 'forget', { method: 'POST' });
    }
    systemRoots().delete(systemId);
    pendingSyncBySystem.current.delete(systemId);
    if (pendingSync?.systemId === systemId) setPendingSync(null);
    const nextSystems = systems.filter(item => item.id !== systemId),
      nextUsers = users.filter(user => user.systemId !== systemId),
      nextSelected = nextSystems.find(item => !item.archived)?.id ?? nextSystems[0]?.id ?? '';
    setSystems(nextSystems);
    setUsers(nextUsers);
    setFolderNames(current => {
      const copy = { ...current };
      delete copy[systemId];
      return copy;
    });
    setStorageHealth(current => {
      const copy = { ...current };
      delete copy[systemId];
      return copy;
    });
    // Deleting a system other than the one in use leaves that session, its lease, and its unpublished work alone.
    if (activeSystemId && activeSystemId !== systemId) return;
    setSelected(nextSelected);
    trackerWindow().__activeSystemId = '';
    setSessionState('unmapped');
    setSessionMessage(
      `${deleted.name} was removed from this app. Its mapped folder, evidence, database, and backups were retained and can be mapped again.`
    );
    if (nextSelected) await selectInformationSystem(nextSelected);
  }

  return {
    selectInformationSystem,
    updateInformationSystem,
    deleteInformationSystem,
    recordNotificationDraft,
    prepareIndividualNotificationDraft,
    saveUser,
    editUserInformation,
    deleteUserRecord
  };
}
