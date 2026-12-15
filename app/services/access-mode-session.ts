import { decodeJsonResponse, objectValue } from '../infrastructure/runtime-decoders.ts';
import { offlineSnapshotRecords } from '../application/offline-snapshot.ts';
import {
  organizationStatusPackageRequiresPassphrase,
  organizationStatusTrustNote,
  parseOrganizationStatusPackage
} from '../application/organization-status-package.ts';
import { notify } from '../lib/notifications.ts';
import {
  downgradeLauncherSession,
  launcherHeaders,
  openLauncherSession,
  upgradeLauncherSession
} from '../infrastructure/launcher-session-client.ts';
import { validateOperatorFullName } from '../lib/operator-identity.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import { type AccessMode } from '../lib/session-utils.ts';
import { showOperationalError } from './page-helpers.ts';
import {
  acquireLease,
  appendAudit,
  leaseHolderMessage,
  reportOperationalError,
  rootFor,
  systemRoots,
  trackerWindow
} from './storage-session.ts';
import { releaseLease, verifyMappedStorageHealth, warnAuditFailure } from './system-storage.ts';
import { type PageContext } from './page-context.ts';

/** What choosing and switching the access mode, and opening an Organization Status File, use from the page. */
export type AccessModeContext = Pick<
  PageContext,
  | 'accessMode'
  | 'activateReadOnlyRecovery'
  | 'applyVerifiedSystemManifest'
  | 'effectiveSelected'
  | 'lastActivity'
  | 'mappingRestoreStarted'
  | 'offerLegacyWorkspaceRecovery'
  | 'publishSystemWorkspace'
  | 'recordVerificationRecovery'
  | 'sessionId'
  | 'sessionState'
  | 'setAccessMode'
  | 'setFolderNames'
  | 'setOperatorFullName'
  | 'setReadOnlyRecovery'
  | 'setRecognitionAliases'
  | 'setSelected'
  | 'setSessionMessage'
  | 'setSessionState'
  | 'setStorageHealth'
  | 'setSystems'
  | 'setUsers'
  | 'syncRunning'
  | 'systems'
  | 'updateHealth'
  | 'users'
>;

/**
 * Saving the operator's name, choosing or switching between Read-Only and Full Access, and opening an Organization
 * Status File snapshot. The page calls this on every render, so each function sees that render's state, as it did
 * when these were declared inside the page component.
 */
export function createAccessModeSession(context: AccessModeContext) {
  const {
    accessMode,
    activateReadOnlyRecovery,
    applyVerifiedSystemManifest,
    effectiveSelected,
    lastActivity,
    mappingRestoreStarted,
    offerLegacyWorkspaceRecovery,
    publishSystemWorkspace,
    recordVerificationRecovery,
    sessionId,
    sessionState,
    setAccessMode,
    setFolderNames,
    setOperatorFullName,
    setReadOnlyRecovery,
    setRecognitionAliases,
    setSelected,
    setSessionMessage,
    setSessionState,
    setStorageHealth,
    setSystems,
    setUsers,
    syncRunning,
    systems,
    updateHealth,
    users
  } = context;
  async function saveOperatorIdentity(value: string) {
    const validation = validateOperatorFullName(value);
    if (!validation.valid) throw new Error(validation.error);
    if (!trackerWindow().__portableHost) {
      trackerWindow().__operatorFullName = validation.value;
      setOperatorFullName(validation.value);
      return;
    }
    const response = await fetch('/api/operator-profile', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fullName: validation.value })
    });
    if (!response.ok)
      throw new Error(
        (await response.text()).slice(0, 500) ||
          'The Windows launcher could not save the operator profile.'
      );
    const result = await decodeJsonResponse(response, 'Operator profile', value =>
      objectValue(value, 'Operator profile')
    );
    if (
      typeof result.user !== 'string' ||
      result.user !== trackerWindow().__windowsUser ||
      typeof result.fullName !== 'string' ||
      result.fullName !== validation.value ||
      typeof result.actor !== 'string'
    )
      throw new Error('The Windows launcher returned an invalid operator identity confirmation.');
    trackerWindow().__operatorFullName = result.fullName;
    setOperatorFullName(result.fullName);
  }
  async function chooseAccessMode(mode: Exclude<AccessMode, 'unselected'>) {
    try {
      await openLauncherSession(mode);
      trackerWindow().__trackerAccessMode = mode;
      lastActivity.current = Date.now();
      setAccessMode(mode);
      setSessionMessage('');
    } catch (error) {
      const reported = await reportOperationalError(
        'Access mode selection failed.',
        error,
        trackerWindow().__activeSystemId,
        { audit: false, fallback: 'The launcher could not open the selected access mode.' }
      );
      setSessionMessage(reported.message);
      setSessionState('blocked');
    }
  }
  async function switchAccessMode() {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (sessionState !== 'active' || accessMode === 'unselected' || syncRunning || !root) return;
    setSessionState('starting');
    setSessionMessage(
      accessMode === 'full'
        ? 'Saving changes and switching to Read-Only Access…'
        : 'Requesting the exclusive Full Access editor session…'
    );
    if (accessMode === 'full')
      try {
        await publishSystemWorkspace(root, systemId, systems, users);
        await downgradeLauncherSession();
        trackerWindow().__trackerAccessMode = 'read-only';
        setAccessMode('read-only');
        lastActivity.current = Date.now();
        setSessionState('active');
        setSessionMessage(
          'Read-Only Access is active. Status lookup remains available; changes are blocked.'
        );
        warnAuditFailure(
          await appendAudit(
            'ACCESS MODE SWITCH: Full Access changed to Read-Only Access after verified publication and editor-lease release',
            systemId
          )
        );
        return;
      } catch (error) {
        const reported = await reportOperationalError(
          'Switch to Read-Only Access failed.',
          error,
          systemId,
          { audit: false }
        );
        setSessionMessage(reported.message);
        setSessionState('active');
        return;
      }
    try {
      await upgradeLauncherSession();
      trackerWindow().__trackerAccessMode = 'full';
      const lease = await acquireLease(root, sessionId);
      if (!lease.acquired) throw new SessionLeaseLostError(leaseHolderMessage(lease));
      try {
        const verification = await verifyMappedStorageHealth(root, systemId, true, true);
        if (verification.manifest)
          await applyVerifiedSystemManifest(systemId, verification.manifest);
        recordVerificationRecovery(systemId, verification);
        updateHealth(systemId, {
          status: 'healthy',
          lastSaved: verification.saved,
          lastBackup: verification.backup,
          message:
            'Full Access integrity verification passed and the exclusive editor lease is active.'
        });
      } catch (error) {
        if (
          await offerLegacyWorkspaceRecovery(
            error,
            root,
            systemId,
            'Switch to Full Access storage verification failed.'
          )
        )
          return;
        await releaseLease(root, sessionId).catch(() => undefined);
        throw error;
      }
      setAccessMode('full');
      setReadOnlyRecovery(null);
      lastActivity.current = Date.now();
      setSessionState('active');
      setSessionMessage('');
      warnAuditFailure(
        await appendAudit(
          'ACCESS MODE SWITCH: Read-Only Access changed to Full Access after integrity verification and exclusive editor-lease acquisition',
          systemId
        )
      );
    } catch (error) {
      // Another operator having Full Access is not a storage failure: stay in Read-Only with storage healthy, say who has it, and write no error report.
      if (error instanceof SessionLeaseLostError) {
        await downgradeLauncherSession().catch(() => undefined);
        trackerWindow().__trackerAccessMode = 'read-only';
        setAccessMode('read-only');
        lastActivity.current = Date.now();
        setSessionState('active');
        setSessionMessage('');
        updateHealth(systemId, {
          status: 'healthy',
          message: 'Read-Only access is active. Status lookup and evidence viewing are available.'
        });
        notify(
          `${error.message} Read-Only Access remains active; choose Switch to Full Access again after they log off.`,
          'info',
          'Full Access Is in Use'
        );
        return;
      }
      const reported = await reportOperationalError(
        'Switch to Full Access failed.',
        error,
        systemId,
        { audit: false }
      );
      await activateReadOnlyRecovery(
        systemId,
        'Switch to Full Access failed.',
        error,
        `Read-Only Access remains active. ${reported.message}`,
        reported.detail
      );
    }
  }
  async function openOrganizationStatusFile(file: File) {
    try {
      await openLauncherSession('read-only');
      const text = await file.text(),
        requiresPassphrase = organizationStatusPackageRequiresPassphrase(text),
        entered = requiresPassphrase
          ? window.prompt(
              'This organization snapshot is encrypted. Enter the separately provided passphrase.'
            )
          : '';
      if (requiresPassphrase && entered === null) return;
      const parsed = await parseOrganizationStatusPackage(text, entered ?? ''),
        payload = parsed.payload,
        {
          systemId: offlineSystemId,
          system: offlineSystem,
          users: offlineUsers
        } = offlineSnapshotRecords(payload);
      mappingRestoreStarted.current = true;
      systemRoots().clear();
      trackerWindow().__trackerAccessMode = 'read-only';
      trackerWindow().__activeSystemId = offlineSystemId;
      lastActivity.current = Date.now();
      setAccessMode('read-only');
      setSystems([offlineSystem]);
      setUsers(offlineUsers);
      setRecognitionAliases([]);
      setSelected(offlineSystemId);
      setFolderNames({
        [offlineSystemId]: `Offline Snapshot · ${new Date(payload.generatedAtUtc).toLocaleString()}`
      });
      setStorageHealth({
        [offlineSystemId]: {
          status: 'healthy',
          message: organizationStatusTrustNote(requiresPassphrase)
        }
      });
      setSessionState('active');
      setSessionMessage('');
    } catch (error) {
      await showOperationalError(
        'Organization status file could not be opened.',
        error,
        trackerWindow().__activeSystemId,
        { audit: false, fallback: 'The file is invalid or its integrity check failed.' }
      );
    }
  }
  return {
    saveOperatorIdentity,
    chooseAccessMode,
    switchAccessMode,
    openOrganizationStatusFile
  };
}
