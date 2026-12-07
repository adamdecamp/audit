import type { Dispatch, SetStateAction, RefObject } from 'react';
import { type AccessMode } from '../lib/session-utils.ts';
import {
  type Artifact,
  type ChangeRecord,
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import { InputError } from '../lib/input-error.ts';
import {
  type NotificationIssue,
  type NotificationState,
  type NotificationTemplate,
  individualNotificationBody,
  notificationTemplateFor,
  notificationWordingFor,
  outlookDraftSubject
} from '../application/notification-utils.ts';
import {
  type PendingEvidenceMove,
  newPendingEvidenceMove,
  updatePendingEvidenceQueue,
  withPendingMoves
} from '../domain/pending-evidence-moves.ts';
import {
  type PendingSync,
  type StorageHealth,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import type { StorageVerificationResponse } from '../infrastructure/portable-contracts.ts';
import {
  type PublishResponse,
  decodeOperationReceipt
} from '../infrastructure/portable-contracts.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import {
  acquireLease,
  appendAudit,
  appendAudits,
  currentActor,
  isPortableRoot,
  leaseHolderMessage,
  portableRequest,
  reportOperationalError,
  requireActiveLease,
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
import { artifactEvidenceReference } from './evidence-storage.ts';
import { canonicalArtifactKind, identityKey } from '../lib/filename-utils.ts';
import { changeDescription } from '../domain/change-description.ts';
import {
  clearComplianceNotificationHistory,
  evidenceAssociationMatchesTransfer,
  isComplianceNotificationChange,
  recordComplianceNotificationHistory,
  recordIndividualComplianceNotificationHistory
} from '../application/workflow-utils.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import {
  formatAffiliatedOrganizations,
  normalizeAffiliatedOrganizations
} from '../lib/affiliated-organization-utils.ts';
import { formatDeleteUserCompletionAudit } from '../application/user-deletion-service.ts';
import { individualEmailCc } from '../domain/organization-contacts.ts';
import { isValidTimeZone } from '../lib/compliance-time-zone.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { officialEmailUpdate } from '../lib/user-update-utils.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import { operatorProvenance } from '../application/extraction-provenance.ts';
import {
  readManifestAfterStorageSettles,
  releaseLease,
  scanPathKey,
  verifyMappedStorageHealth,
  warnAuditFailure
} from './system-storage.ts';
import { requirementPolicyFor } from '../domain/user-requirements.ts';
import { startLauncherProtectedOperation } from '../infrastructure/launcher-session-client.ts';
import { systemEditAuditEntries, systemEditIsUnchanged } from '../application/system-edit.ts';
import { userInformationEditConflicts } from '../application/user-match-service.ts';
import { userInformationEditNotice } from '../application/user-information-edit.ts';
import { validEmail } from './page-helpers.ts';
import { validOrganizationFolderName } from '../application/document-renamer-utils.ts';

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
    activeUser,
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
    setActiveUser,
    setFolderNames,
    setModal,
    setPendingSync,
    setSelected,
    setSessionMessage,
    setSessionState,
    setStorageHealth,
    setSystems,
    setUsers,
    syncAbort,
    syncInProgress,
    systems,
    updateHealth,
    users,
    writeSystemManifest
  } = context;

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

  async function recordNotificationDraft(
    userIds: string[],
    state: NotificationState,
    artifact: string,
    batchNumber: number,
    batchTotal: number
  ) {
    const selectedIds = new Set(userIds),
      timestamp = new Date().toISOString(),
      nextUsers = recordComplianceNotificationHistory(
        users,
        selectedIds,
        state,
        artifact,
        timestamp,
        currentActor(),
        batchNumber,
        batchTotal
      ),
      systemIds = Array.from(
        new Set(nextUsers.filter(user => selectedIds.has(user.id)).map(user => user.systemId))
      );
    for (const systemId of systemIds) {
      const root = rootFor(systemId);
      if (!root)
        throw new Error(
          `The mapped folder for ${systems.find(system => system.id === systemId)?.name ?? systemId} is unavailable.`
        );
      await writeSystemManifest(root, systemId, systems, nextUsers);
    }
    setUsers(nextUsers);
    if (activeUser && selectedIds.has(activeUser.id))
      setActiveUser(nextUsers.find(user => user.id === activeUser.id) ?? activeUser);
  }

  async function prepareIndividualNotificationDraft(
    user: UserRecord,
    issues: NotificationIssue[],
    ccContactIds: string[] = []
  ) {
    const root = rootFor(user.systemId),
      system = systems.find(item => item.id === user.systemId),
      systemName = system?.name ?? 'Information System',
      cc = individualEmailCc(
        system?.organizationContacts ?? [],
        user.organization,
        ccContactIds,
        user.email
      );
    if (!root)
      throw new Error(
        `Map the shared folder for ${systemName} before preparing this draft so its audit and User Record history can be saved.`
      );
    if (!validEmail(user.email.trim()))
      throw new Error(
        'Add a valid Official Email to this User Record before preparing an Outlook draft.'
      );
    if (!issues.length)
      throw new Error(
        'This user has no missing, due-soon, or overdue requirements to include in a draft.'
      );
    const templateTypes = Array.from(
        new Set(
          issues
            .map(issue => notificationTemplateFor(issue.state, issue.requirement))
            .filter((value): value is Exclude<NotificationTemplate, null> => value !== null)
        )
      ),
      priorDraftCount = (user.changes ?? []).filter(isComplianceNotificationChange).length,
      attemptNumber = priorDraftCount + 1,
      body = individualNotificationBody(
        issues,
        attemptNumber,
        notificationWordingFor([requirementPolicyFor(user.systemId)])
      ),
      subject = outlookDraftSubject(
        'Action Required',
        systemName,
        'Account Documents',
        `Contact Attempt ${attemptNumber}`
      ),
      mailto = `mailto:${encodeURIComponent(user.email.trim())}?subject=${encodeURIComponent(subject)}${cc.emails.length ? `&cc=${encodeURIComponent(cc.emails.join(','))}` : ''}&body=${encodeURIComponent(body)}`,
      templateSummary = templateTypes.length ? templateTypes.join(', ') : 'none';
    if (templateTypes.length && !isPortableRoot(root))
      throw new Error(
        'The portable Windows launcher is required to attach the applicable Template-folder documents. Open the packaged Windows application and try again.'
      );
    const action = `PREPARE INDIVIDUAL OUTLOOK DRAFT: ${user.last}, ${user.first}; ${user.email}; contact attempt ${attemptNumber}; requirements ${issues.map(issue => `${issue.requirement} (${issue.state})`).join(', ')}; managed templates ${templateSummary}${cc.labels.length ? `; CC ${cc.labels.join(', ')}` : ''}`;
    if (!(await appendAudit(action, user.systemId)))
      throw new Error(
        'The tamper-evident audit record could not be written, so the Outlook draft was not prepared.'
      );
    const timestamp = new Date().toISOString(),
      nextUsers = recordIndividualComplianceNotificationHistory(
        users,
        user.id,
        issues,
        timestamp,
        currentActor()
      );
    await writeSystemManifest(root, user.systemId, systems, nextUsers);
    setUsers(nextUsers);
    setActiveUser(nextUsers.find(item => item.id === user.id) ?? user);
    const updatedUser = nextUsers.find(item => item.id === user.id) ?? user;
    if (isPortableRoot(root)) {
      const response = await portableRequest(root, 'outlook-draft', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: user.email.trim(),
            ...(cc.emails.length ? { cc: cc.emails.join(';') } : {}),
            subject,
            body,
            templateTypes,
            auditSystemIds: [user.systemId]
          })
        }),
        result = await decodeJsonResponse(response, 'Outlook draft', decodeOperationReceipt);
      return {
        user: updatedUser,
        message: `Outlook draft queued${templateTypes.length ? ` with ${templateTypes.length} applicable template${templateTypes.length === 1 ? '' : 's'} attached` : ''}${result.operationId ? ` · Operation ${result.operationId}` : ''}. It may take a moment for Outlook to display it.`
      };
    }
    window.location.assign(mailto);
    return {
      user: updatedUser,
      message:
        'Opening the default email application. Attachments and rich filename highlighting require the portable Windows launcher.'
    };
  }

  async function saveUser(
    u: UserRecord,
    action: string,
    uploaded: Artifact[] = [],
    moves: PendingEvidenceMove[] = []
  ) {
    const root = rootFor(u.systemId);
    if (!root) throw new Error('The information system folder is not mapped.');
    const previous = users.find(item => item.id === u.id);
    if (previous && previous.email.trim().toLowerCase() !== u.email.trim().toLowerCase()) {
      const emailUpdate = officialEmailUpdate(
        previous.email,
        u.email,
        users
          .filter(item => item.systemId === u.systemId && item.id !== u.id)
          .map(item => item.email)
      );
      if (!emailUpdate.allowed) throw new Error(emailUpdate.reason);
      u = { ...u, email: emailUpdate.email };
    }
    u = clearComplianceNotificationHistory(u);
    const released: {
      ownerId: string;
      ownerLabel: string;
      artifact: Artifact;
      destination: string;
    }[] = [];
    for (const owner of users.filter(item => item.systemId === u.systemId && item.id !== u.id)) {
      for (const artifact of owner.artifacts) {
        const incoming = uploaded.find(item =>
          evidenceAssociationMatchesTransfer(artifact, item, u)
        );
        if (!incoming) continue;
        let destination = incoming.path ?? '';
        if (
          !artifact.path ||
          !incoming.path ||
          scanPathKey(artifact.path) !== scanPathKey(incoming.path)
        ) {
          const located = await artifactEvidenceReference(root, owner, artifact);
          moves = [
            ...moves,
            newPendingEvidenceMove('archive-file', owner, currentActor(), {
              file: {
                kind: artifact.kind,
                filename: artifact.filename,
                path: located.path,
                ...(artifact.sha256 ? { sha256: artifact.sha256 } : {})
              }
            })
          ];
          destination = `${located.path} (Archive at the next Session Commit)`;
        }
        released.push({
          ownerId: owner.id,
          ownerLabel: `${owner.last}, ${owner.first}`,
          artifact,
          destination
        });
      }
    }
    const releasedByOwner = new Map<string, typeof released>();
    for (const item of released)
      releasedByOwner.set(item.ownerId, [...(releasedByOwner.get(item.ownerId) ?? []), item]);
    const timestamp = new Date().toISOString(),
      targetUser = released.length
        ? {
            ...u,
            changes: [
              ...(u.changes ?? []),
              {
                timestamp,
                actor: currentActor(),
                action: 'Transfer Evidence Association',
                description: changeDescription(
                  `Accepted ${released.length} evidence association${released.length === 1 ? '' : 's'} released from ${Array.from(new Set(released.map(item => item.ownerLabel))).join(', ')}.`
                ),
                rolesBefore: [...u.roles],
                rolesAfter: [...u.roles],
                files: released.map(item => item.artifact.filename)
              }
            ]
          }
        : u,
      nextUsers = users.map(item => {
        if (item.id === u.id) return targetUser;
        const transfers = releasedByOwner.get(item.id);
        if (!transfers?.length) return item;
        const keys = new Set(
            transfers.map(
              transfer =>
                `${canonicalArtifactKind(transfer.artifact.kind)}\u0000${transfer.artifact.filename.toUpperCase()}`
            )
          ),
          artifacts = item.artifacts.filter(
            artifact =>
              !keys.has(
                `${canonicalArtifactKind(artifact.kind)}\u0000${artifact.filename.toUpperCase()}`
              )
          ),
          change: ChangeRecord = {
            timestamp,
            actor: currentActor(),
            action: 'Release Evidence Association',
            description: `Transferred ${transfers.length} evidence association${transfers.length === 1 ? '' : 's'} to ${u.last}, ${u.first}.`,
            rolesBefore: [...item.roles],
            rolesAfter: [...item.roles],
            files: transfers.map(transfer => transfer.artifact.filename)
          };
        return clearComplianceNotificationHistory({
          ...item,
          artifacts,
          changes: [...(item.changes ?? []), change]
        });
      }),
      nextSystems = systems.map(item =>
        item.id === u.systemId
          ? withPendingMoves(
              item,
              updatePendingEvidenceQueue(item.pendingEvidenceMoves, moves, [
                { userId: u.id, work: u.disabled ? 'restore-saar' : 'archive-user' }
              ])
            )
          : item
      );
    await writeSystemManifest(root, u.systemId, nextSystems, nextUsers);
    setSystems(nextSystems);
    setUsers(nextUsers);
    setActiveUser(targetUser);
    const transferSummary = released.length
      ? `; transferred ${released.length} evidence association${released.length === 1 ? '' : 's'} from ${Array.from(new Set(released.map(item => item.ownerLabel))).join(', ')}; prior locations ${released.map(item => item.destination).join(', ')}`
      : '';
    warnAuditFailure(await appendAudit(`${action}${transferSummary}`, u.systemId));
  }

  async function editUserInformation(
    previous: UserRecord,
    input: Pick<
      UserRecord,
      'last' | 'first' | 'middle' | 'email' | 'organization' | 'affiliatedOrganizations'
    >
  ) {
    const root = rootFor(previous.systemId);
    if (!root) throw new Error('Map this system before editing user information.');
    await requireActiveLease(root);
    const last = oneLine(input.last),
      first = oneLine(input.first),
      middle = oneLine(input.middle).slice(0, 10),
      organization = oneLine(input.organization),
      affiliatedOrganizations = normalizeAffiliatedOrganizations(input.affiliatedOrganizations),
      emailResult = officialEmailUpdate(
        previous.email,
        input.email,
        users
          .filter(item => item.systemId === previous.systemId && item.id !== previous.id)
          .map(item => item.email)
      );
    if (!last || last.length > 100 || !first || first.length > 100)
      throw new InputError('First and Last Name are required and limited to 100 characters.');
    if (middle.length > 20) throw new InputError('Middle Initial is limited to 20 characters.');
    if (!validOrganizationFolderName(organization))
      throw new InputError('Select or enter a valid storage organization folder name.');
    if (!emailResult.allowed) throw new InputError(emailResult.reason);
    const identityChanged =
      identityKey(previous.last, previous.first) !== identityKey(last, first) ||
      previous.organization.trim().toUpperCase() !== organization.toUpperCase();
    if (previous.disabled && identityChanged)
      throw new InputError(
        'Re-enable a disabled user before changing the name or storage organization. Official Email, Middle Initial, and affiliations can still be corrected.'
      );
    const conflictSummary = userInformationEditConflicts(
      previous,
      { last, first, organization, email: emailResult.email },
      users
    ).messages.join(' ');
    const affiliationsChanged =
        previous.affiliatedOrganizations.join('\0') !== affiliatedOrganizations.join('\0'),
      changed =
        previous.last !== last ||
        previous.first !== first ||
        previous.middle !== middle ||
        previous.organization !== organization ||
        previous.email !== emailResult.email ||
        affiliationsChanged;
    if (!changed) return previous;
    syncInProgress.current = true;
    lastActivity.current = Date.now();
    let finishLauncherOperation: (() => void) | undefined;
    try {
      finishLauncherOperation = await startLauncherProtectedOperation();
      const extractionProvenance = operatorProvenance(previous.extractionProvenance, {
          identity:
            previous.last !== last || previous.first !== first || previous.middle !== middle
              ? 'Name or Middle Initial edited by the operator.'
              : '',
          organization:
            previous.organization !== organization
              ? 'Storage Organization edited by the operator.'
              : '',
          officialEmail:
            previous.email !== emailResult.email ? 'Official Email edited by the operator.' : ''
        }),
        details = [
          previous.last !== last || previous.first !== first
            ? `name ${previous.last}, ${previous.first} to ${last}, ${first}`
            : '',
          previous.middle !== middle
            ? `Middle Initial ${previous.middle || 'blank'} to ${middle || 'blank'}`
            : '',
          previous.organization !== organization
            ? `storage organization ${previous.organization} to ${organization}`
            : '',
          affiliationsChanged
            ? `affiliated organizations ${formatAffiliatedOrganizations(previous.affiliatedOrganizations) || 'none'} to ${formatAffiliatedOrganizations(affiliatedOrganizations) || 'none'}`
            : '',
          previous.email !== emailResult.email
            ? `Official Email ${previous.email || 'blank'} to ${emailResult.email || 'blank'}`
            : ''
        ].filter(Boolean),
        record: ChangeRecord = {
          timestamp: new Date().toISOString(),
          actor: currentActor(),
          action: 'Edit User Information',
          description: changeDescription(
            [
              ...details,
              identityChanged ? 'Evidence files are renamed at the next Session Commit.' : ''
            ]
              .filter(Boolean)
              .join('; ')
          ),
          rolesBefore: [...previous.roles],
          rolesAfter: [...previous.roles],
          files: []
        },
        savedRecord = clearComplianceNotificationHistory({
          ...previous,
          last,
          first,
          middle,
          organization,
          affiliatedOrganizations,
          email: emailResult.email,
          extractionProvenance,
          artifacts: previous.artifacts,
          changes: [...(previous.changes ?? []), record]
        });
      if (conflictSummary) {
        details.push(`duplicate review required: ${conflictSummary}`);
        savedRecord.changes?.push({
          timestamp: new Date().toISOString(),
          actor: currentActor(),
          action: 'Flag Possible Duplicate After User Edit',
          description: changeDescription(conflictSummary),
          rolesBefore: [...previous.roles],
          rolesAfter: [...previous.roles],
          files: []
        });
      }
      await saveUser(
        savedRecord,
        `EDIT USER INFORMATION: ${previous.last}, ${previous.first}; ${details.join('; ')}${identityChanged ? '; evidence files queued for renaming at the next Session Commit' : ''}`,
        [],
        identityChanged ? [newPendingEvidenceMove('relabel-user', savedRecord, currentActor())] : []
      );
      pendingSyncBySystem.current.delete(previous.systemId);
      if (pendingSync?.systemId === previous.systemId) setPendingSync(null);
      const notice = userInformationEditNotice(0, '', conflictSummary, identityChanged);
      notify(notice.message, notice.tone, notice.title);
      return savedRecord;
    } finally {
      finishLauncherOperation?.();
      syncInProgress.current = false;
      lastActivity.current = Date.now();
    }
  }

  async function deleteUserRecord(user: UserRecord, justification: string) {
    const root = rootFor(user.systemId);
    if (!root) throw new Error('The information system folder is not mapped.');
    const move = newPendingEvidenceMove('archive-deleted-user', user, currentActor(), {
        user: {
          id: user.id,
          last: user.last,
          first: user.first,
          organization: user.organization,
          disabled: user.disabled,
          artifacts: user.artifacts.map(({ kind, filename, path, sha256 }) => ({
            kind,
            filename,
            ...(path ? { path } : {}),
            ...(sha256 ? { sha256 } : {})
          }))
        }
      }),
      nextUsers = users.filter(item => item.id !== user.id),
      nextSystems = systems.map(item =>
        item.id === user.systemId
          ? withPendingMoves(item, updatePendingEvidenceQueue(item.pendingEvidenceMoves, [move]))
          : item
      );
    await writeSystemManifest(root, user.systemId, nextSystems, nextUsers);
    setSystems(nextSystems);
    setUsers(nextUsers);
    setActiveUser(null);
    pendingSyncBySystem.current.delete(user.systemId);
    if (pendingSync?.systemId === user.systemId) setPendingSync(null);
    setModal(null);
    warnAuditFailure(
      await appendAudit(
        formatDeleteUserCompletionAudit({
          last: user.last,
          first: user.first,
          justification,
          moved: [],
          missingErrors: [],
          queued: user.artifacts.length
        }),
        user.systemId
      )
    );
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
