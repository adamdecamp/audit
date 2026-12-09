import type { Dispatch, RefObject, SetStateAction } from 'react';
import { type PendingSync, type StorageRoot } from '../application/tracker-workflow-types.ts';
import { validOrganizationFolderName } from '../application/document-renamer-utils.ts';
import { operatorProvenance } from '../application/extraction-provenance.ts';
import { formatDeleteUserCompletionAudit } from '../application/user-deletion-service.ts';
import { userInformationEditNotice } from '../application/user-information-edit.ts';
import { userInformationEditConflicts } from '../application/user-match-service.ts';
import {
  clearComplianceNotificationHistory,
  evidenceAssociationMatchesTransfer
} from '../application/workflow-utils.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { changeDescription } from '../domain/change-description.ts';
import {
  type PendingEvidenceMove,
  newPendingEvidenceMove,
  updatePendingEvidenceQueue,
  withPendingMoves
} from '../domain/pending-evidence-moves.ts';
import {
  type Artifact,
  type ChangeRecord,
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import { startLauncherProtectedOperation } from '../infrastructure/launcher-session-client.ts';
import {
  formatAffiliatedOrganizations,
  normalizeAffiliatedOrganizations
} from '../lib/affiliated-organization-utils.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import {
  canonicalArtifactKind,
  filenameIdentityMatches,
  identityKey
} from '../lib/filename-utils.ts';
import { InputError } from '../lib/input-error.ts';
import { officialEmailUpdate } from '../lib/user-update-utils.ts';
import { artifactEvidenceReference, refreshEvidenceLocations } from './evidence-storage.ts';
import { showOperationalError } from './page-helpers.ts';
import {
  appendAudit,
  currentActor,
  isPortableRoot,
  portableRequest,
  requireActiveLease,
  rootFor
} from './storage-session.ts';
import { safeFilePart, scanPathKey, warnAuditFailure } from './system-storage.ts';

/** What adding, editing, and deleting user records use from the page: its current state, setters, refs, and page operations. */
export type UserRecordContext = {
  lastActivity: RefObject<number>;
  pendingSync: PendingSync | null;
  pendingSyncBySystem: RefObject<Map<string, PendingSync>>;
  setActiveUser: Dispatch<SetStateAction<UserRecord | null>>;
  setModal: (modal: null) => void;
  setPendingSync: Dispatch<SetStateAction<PendingSync | null>>;
  setSystems: Dispatch<SetStateAction<SystemRecord[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  syncInProgress: RefObject<boolean>;
  systems: SystemRecord[];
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
 * Saving, editing, and deleting user records, and opening a user's evidence. The page calls this on every render,
 * so each function sees that render's state, as it did when these were declared inside the page component.
 */
export function createUserRecordSession(context: UserRecordContext) {
  const {
    lastActivity,
    pendingSync,
    pendingSyncBySystem,
    setActiveUser,
    setModal,
    setPendingSync,
    setSystems,
    setUsers,
    syncInProgress,
    systems,
    users,
    writeSystemManifest
  } = context;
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
  async function openEvidenceLocation(user: UserRecord, artifact: Artifact) {
    const root = rootFor(user.systemId);
    if (!root) {
      notify('Map this information system folder before opening the evidence location.', 'warning');
      return;
    }
    if (!isPortableRoot(root)) {
      notify(
        'Open the packaged Windows application to locate evidence in File Explorer. Browser-only access cannot open Windows folders.',
        'warning',
        'File Explorer Unavailable'
      );
      return;
    }
    const open = async (path: string) =>
      portableRequest(root, `file-location?path=${encodeURIComponent(path)}`, { method: 'POST' });
    try {
      let path =
        artifact.path ||
        `Organizations/${safeFilePart(user.organization)}/${safeFilePart(user.last)}_${safeFilePart(user.first)}/${artifact.filename}`;
      try {
        await open(path);
        return;
      } catch {
        const locations = await refreshEvidenceLocations(root),
          match = locations.evidence.find(
            item =>
              item.filename.toUpperCase() === artifact.filename.toUpperCase() &&
              filenameIdentityMatches(item.filename, user)
          );
        if (!match)
          throw new Error(
            'The referenced evidence file was not found in the active evidence folders. Run Reconciliation for details.'
          );
        path = match.path;
        await open(path);
      }
    } catch (error) {
      await showOperationalError(
        `Evidence location could not be opened for ${artifact.filename}.`,
        error,
        user.systemId,
        { fallback: 'The evidence file could not be located in Windows File Explorer.' }
      );
    }
  }
  return { saveUser, editUserInformation, deleteUserRecord, openEvidenceLocation };
}
