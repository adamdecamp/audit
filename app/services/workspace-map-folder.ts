import {
  type LastLogonRecord,
  decodeSelectedFolderResponse
} from '../infrastructure/portable-contracts.ts';
import { type PortableRoot, type StorageRoot } from '../application/tracker-workflow-types.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import {
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import {
  acquireLease,
  appendAudit,
  isPortableRoot,
  leaseHolderMessage,
  portableRequest,
  reportOperationalError,
  rootFor,
  systemRoots,
  trackerWindow
} from './storage-session.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { decodeTrackerManifest, stripDemoData } from '../application/manifest-service.ts';
import { emptyLastLogonRecord } from '../application/last-logon-utils.ts';
import { errorDetail } from '../lib/error-utils.ts';
import {
  flushPendingErrorReports,
  readLastLogon,
  readManifest,
  readManifestReadOnly,
  releaseLease,
  verifyMappedStorageHealth,
  warnAuditFailure
} from './system-storage.ts';
import { isSyncCancellation } from '../lib/sync-utils.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { showOperationalError, uid } from './page-helpers.ts';
import type { WorkspaceSessionContext } from './workspace-session.ts';
import type { createWorkspaceRecovery } from './workspace-recovery.ts';
import type { createWorkspacePublication } from './workspace-publication.ts';

/**
 * Mapping a shared folder (or the portable app's workspace) to an information system and opening the local workspace,
 * for the workspace and session lifecycle. createWorkspaceSession builds it on each render with the same context.
 */
export function createWorkspaceFolderMapping(
  context: WorkspaceSessionContext,
  {
    publishSystemWorkspace,
    writeSystemManifest,
    activateReadOnlyRecovery,
    recordVerificationRecovery,
    offerLegacyWorkspaceRecovery
  }: {
    publishSystemWorkspace: ReturnType<typeof createWorkspacePublication>['publishSystemWorkspace'];
    writeSystemManifest: ReturnType<typeof createWorkspacePublication>['writeSystemManifest'];
    activateReadOnlyRecovery: ReturnType<
      typeof createWorkspaceRecovery
    >['activateReadOnlyRecovery'];
    recordVerificationRecovery: ReturnType<
      typeof createWorkspaceRecovery
    >['recordVerificationRecovery'];
    offerLegacyWorkspaceRecovery: ReturnType<
      typeof createWorkspaceRecovery
    >['offerLegacyWorkspaceRecovery'];
  }
) {
  const {
    accessMode,
    effectiveSelected,
    lastActivity,
    presentLastLogon,
    sessionId,
    sessionState,
    setFolderNames,
    setRecognitionAliases,
    setSelected,
    setSessionMessage,
    setSessionState,
    setSystems,
    setUsers,
    syncAbort,
    systems,
    updateHealth,
    users
  } = context;

  async function mapFolder(targetSystemId = effectiveSelected) {
    if (accessMode === 'unselected') return;
    if (syncAbort.current) {
      notify('Stop the current Sync before mapping another system folder.', 'warning');
      return;
    }
    const readOnly = accessMode === 'read-only';
    let h: StorageRoot | undefined,
      acquired = false,
      accepted = false,
      mappedSystemId = targetSystemId,
      verifiedLastLogon: LastLogonRecord | undefined;
    try {
      let existing: {
          systems: SystemRecord[];
          users: UserRecord[];
          recognitionAliases: RecognitionAlias[];
        } | null,
        pendingSelection: string | undefined;
      const current = systems.find(s => s.id === targetSystemId);
      // The launcher only inspects the chosen folder; nothing is mapped until the checks below accept it, so a refusal changes nothing.
      // Opening a different system's folder leaves the open one the way switching systems does: its workspace is published and its editor lease released.
      const leaveOpenSystem = async () => {
        const previous = trackerWindow().__activeSystemId,
          previousRoot =
            previous && previous !== targetSystemId && sessionState === 'active'
              ? rootFor(previous)
              : undefined;
        if (!previous || !previousRoot) return;
        const name = systems.find(item => item.id === previous)?.name ?? previous;
        if (readOnly) {
          warnAuditFailure(
            await appendAudit(`READ-ONLY SESSION SWITCH: leaving system ${name}`, previous)
          );
          return;
        }
        await publishSystemWorkspace(previousRoot, previous, systems, users);
        warnAuditFailure(
          await appendAudit(
            `FULL ACCESS SYSTEM SWITCH: local workspace published before leaving system ${name}`,
            previous
          )
        );
        await releaseLease(previousRoot, sessionId);
      };
      const confirmFolder = async () => {
        if (pendingSelection && h && isPortableRoot(h)) {
          const confirmed = await decodeJsonResponse(
            await portableRequest(
              h,
              `select-confirm?selection=${encodeURIComponent(pendingSelection)}`,
              { method: 'POST' }
            ),
            'Folder selection',
            decodeSelectedFolderResponse
          );
          pendingSelection = undefined;
          h = { ...h, name: confirmed.folderName ?? h.name };
        }
        accepted = true;
        await leaveOpenSystem();
      };
      if (trackerWindow().__portableHost) {
        const storageId = targetSystemId || uid(),
          provisional: PortableRoot = { kind: 'portable', systemId: storageId, name: '' },
          response = await portableRequest(provisional, readOnly ? 'select-readonly' : 'select', {
            method: 'POST'
          }),
          selection = await decodeJsonResponse(
            response,
            'Folder selection',
            decodeSelectedFolderResponse
          );
        if (selection.cancelled) return;
        pendingSelection = selection.selection;
        h = { ...provisional, name: selection.folderName ?? 'Mapped system folder' };
        if (selection.manifest) {
          const normalized = decodeTrackerManifest(selection.manifest);
          if (!normalized)
            throw new Error('The selected folder contains an invalid system manifest.');
          existing = stripDemoData(normalized);
        } else existing = null;
      } else {
        const picker = trackerWindow().showDirectoryPicker;
        if (!picker) {
          notify(
            'Folder mapping requires Chrome or Edge. Details: this browser does not expose the required folder-selection API. Audit: no mapped system audit log is available.',
            'warning',
            'Folder Mapping Unavailable'
          );
          return;
        }
        h = await picker({ mode: readOnly ? 'read' : 'readwrite' });
        if (!readOnly) await h.getDirectoryHandle('Template', { create: true });
        existing = readOnly ? await readManifestReadOnly(h) : await readManifest(h);
      }
      let nextSystems = systems,
        nextUsers = users;
      if (existing) {
        if (existing.systems.length !== 1)
          throw new Error(
            'This folder does not contain a single-system tracker manifest. Select the shared folder for one information system.'
          );
        const stored = existing.systems[0];
        if (current && stored.id !== current.id)
          throw new Error(`This folder belongs to ${stored.name}, not ${current.name}.`);
        await confirmFolder();
        mappedSystemId = stored.id;
        nextSystems = [...systems.filter(s => s.id !== stored.id), stored];
        nextUsers = [
          ...users.filter(u => u.systemId !== stored.id),
          ...existing.users.filter(u => u.systemId === stored.id)
        ];
        setSystems(nextSystems);
        setUsers(nextUsers);
        setRecognitionAliases(currentAliases => [
          ...currentAliases.filter(alias => alias.systemId !== stored.id),
          ...existing.recognitionAliases.filter(alias => alias.systemId === stored.id)
        ]);
        setSelected(stored.id);
      } else {
        if (readOnly)
          throw new Error(
            'Read-Only Access requires an existing initialized A.U.D.I.T. system folder.'
          );
        if (!current)
          throw new Error(
            'Add an information system first, or select a folder that already contains a system manifest.'
          );
        await confirmFolder();
        mappedSystemId = current.id;
        setSelected(current.id);
      }
      const mappedLease = readOnly ? { acquired: true } : await acquireLease(h, sessionId);
      if (!mappedLease.acquired) {
        const holder = leaseHolderMessage(mappedLease),
          error = new SessionLeaseLostError(holder);
        systemRoots().set(mappedSystemId, h);
        trackerWindow().__activeSystemId = mappedSystemId;
        setFolderNames(names => ({ ...names, [mappedSystemId]: h!.name }));
        presentLastLogon(
          await readLastLogon(h).catch(() => emptyLastLogonRecord()),
          mappedSystemId,
          nextSystems
        );
        await activateReadOnlyRecovery(
          mappedSystemId,
          'Mapped-folder editor lease acquisition failed.',
          error,
          `${holder} The mapped system is available in Read-Only mode.`,
          `${holder} Protected Read-Only status is available.`
        );
        warnAuditFailure(
          await appendAudit(
            'READ-ONLY SESSION START: mapped system opened without Full Access because another operator owns the exclusive editor lease',
            mappedSystemId
          )
        );
        return { handle: h, systemId: mappedSystemId };
      }
      acquired = !readOnly;
      systemRoots().set(mappedSystemId, h);
      trackerWindow().__activeSystemId = mappedSystemId;
      void flushPendingErrorReports(mappedSystemId);
      setFolderNames(names => ({ ...names, [mappedSystemId!]: h!.name }));
      if (!readOnly) {
        try {
          if (!existing) {
            await writeSystemManifest(h, mappedSystemId, nextSystems, nextUsers);
            await publishSystemWorkspace(h, mappedSystemId, nextSystems, nextUsers);
          }
          updateHealth(mappedSystemId, {
            status: 'checking',
            message: 'Running required startup integrity verification…'
          });
          const verification = await verifyMappedStorageHealth(h, mappedSystemId, true, true);
          verifiedLastLogon = verification.lastLogon;
          recordVerificationRecovery(mappedSystemId, verification);
          updateHealth(mappedSystemId, {
            status: 'healthy',
            lastSaved: verification.saved,
            lastBackup: verification.backup,
            message: `Startup health verified the live database checksum, ${verification.filename}, and ${verification.auditEntries} audit entries${verification.checksumInitialized ? ' and established the legacy database checksum baseline' : ''}.${verification.backupRecoveryWarning ? ` ${verification.backupRecoveryWarning}` : ''}`
          });
        } catch (error) {
          if (
            await offerLegacyWorkspaceRecovery(
              error,
              h,
              mappedSystemId,
              'Mapped-folder startup storage verification failed.'
            )
          )
            return { handle: h, systemId: mappedSystemId };
          await releaseLease(h, sessionId);
          acquired = false;
          const reported = await reportOperationalError(
            'Mapped-folder startup storage verification failed.',
            error,
            mappedSystemId,
            { audit: false }
          );
          await activateReadOnlyRecovery(
            mappedSystemId,
            'Mapped-folder startup storage verification failed.',
            error,
            `Full Access was not opened because startup integrity verification failed. Read-Only Access remains available. ${reported.message}`,
            reported.detail
          );
          return { handle: h, systemId: mappedSystemId };
        }
      }
      if (!verifiedLastLogon)
        verifiedLastLogon = await readLastLogon(h).catch(() => emptyLastLogonRecord());
      presentLastLogon(verifiedLastLogon, mappedSystemId, nextSystems);
      setSessionState('active');
      setSessionMessage('');
      lastActivity.current = Date.now();
      warnAuditFailure(
        await appendAudit(
          `${readOnly ? 'READ-ONLY SESSION START' : 'MAP SYSTEM FOLDER'}: ${nextSystems.find(s => s.id === mappedSystemId)?.name}; loaded ${nextUsers.filter(u => u.systemId === mappedSystemId).length} users${readOnly ? '; no editor lease acquired' : '; startup integrity verified; Sync not started'}`,
          mappedSystemId
        )
      );
      if (readOnly)
        updateHealth(mappedSystemId, {
          status: 'healthy',
          message: 'Read-Only access is active. Status lookup and evidence viewing are available.'
        });
      return { handle: h, systemId: mappedSystemId };
    } catch (error) {
      if (acquired && h) await releaseLease(h, sessionId);
      const reported = !isSyncCancellation(error)
        ? await showOperationalError(
            'System folder mapping failed.',
            error,
            mappedSystemId || targetSystemId
          )
        : undefined;
      if (!accepted) return;
      /* refused before anything was mapped: the current session and its health stay as they were */ if (
        mappedSystemId &&
        rootFor(mappedSystemId) === h
      )
        systemRoots().delete(mappedSystemId);
      updateHealth(mappedSystemId || targetSystemId, {
        status: 'error',
        message: reported?.detail ?? errorDetail(error, 'Folder mapping failed.')
      });
      setSessionState('unmapped');
      return;
    }
  }

  async function openLocalWorkspace() {
    const root = rootFor(effectiveSelected);
    if (!root || !isPortableRoot(root)) return;
    try {
      await portableRequest(root, 'workspace-open', { method: 'POST' });
    } catch (error) {
      await showOperationalError('Local workspace could not be opened.', error, effectiveSelected, {
        fallback: 'The local staging workspace could not be opened in File Explorer.'
      });
    }
  }

  return { mapFolder, openLocalWorkspace };
}
