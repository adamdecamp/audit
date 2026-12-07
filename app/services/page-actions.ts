import type { Dispatch, SetStateAction, RefObject } from 'react';
import { type AccessMode } from '../lib/session-utils.ts';
import {
  type Artifact,
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import {
  type LastResultKind,
  clearLastResult,
  lastResultsNotice,
  readLastResults,
  recordsFingerprint,
  restoredSyncReview
} from '../application/last-results.ts';
import { type LastResultsState } from '../components/LastResultsPanel.tsx';
import { type NotificationState } from '../application/notification-utils.ts';
import {
  type PendingSync,
  type PortableRoot,
  type StorageRoot
} from '../application/tracker-workflow-types.ts';
import { SaveGenerations } from '../application/sync-review-guard.ts';
import { type SyncMode } from '../lib/sync-mode-utils.ts';
import {
  appendAudit,
  isPortableRoot,
  portableRequest,
  rootFor,
  trackerWindow
} from './storage-session.ts';
import { calendarDateIn, complianceTimeZoneFor } from '../lib/compliance-time-zone.ts';
import { directoryPageSize } from '../lib/pagination-utils.ts';
import { filenameIdentityMatches } from '../lib/filename-utils.ts';
import { filteredDirectoryCsvRows } from '../application/csv-utils.ts';
import { launcherHeaders } from '../infrastructure/launcher-session-client.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { organizationFolderNames, refreshEvidenceLocations } from './evidence-storage.ts';
import { outlookRequest, showOperationalError } from './page-helpers.ts';
import { safeFilePart, warnAuditFailure } from './system-storage.ts';
import { sha256Hex } from '../application/backup-utils.ts';
import { validateOperatorFullName } from '../lib/operator-identity.ts';

// Last results already announced in this window, so each is noticed once.
const lastResultsNoticed = new Set<string>();

/** What the page's remaining operator actions use from the page: its current state, setters, refs, and the operations its other services return. */
export type PageActionsContext = {
  accessMode: AccessMode;
  accountFilter: string;
  affiliationFilter: string;
  artifactFilter: string;
  effectiveSelected: string;
  emailFilter: string;
  mapFolder: (
    targetSystemId?: string
  ) => Promise<{ handle: FileSystemDirectoryHandle | PortableRoot; systemId: string } | undefined>;
  orgFilter: string;
  pendingSyncBySystem: RefObject<Map<string, PendingSync>>;
  privTypeFilter: string;
  query: string;
  recognitionAliases: RecognitionAlias[];
  resetFilters: () => void;
  roleFilter: string;
  saarFilter: string;
  saveGenerations: SaveGenerations;
  setActiveUser: Dispatch<SetStateAction<UserRecord | null>>;
  setArtifactFilter: Dispatch<SetStateAction<string>>;
  setComplianceFilter: Dispatch<SetStateAction<string>>;
  setDirectoryPageIndex: Dispatch<SetStateAction<number>>;
  setDirectoryRowsPerPage: Dispatch<SetStateAction<number>>;
  setLastResults: Dispatch<SetStateAction<LastResultsState | null>>;
  setMessagePreset: Dispatch<SetStateAction<NotificationState>>;
  setModal: (modal: null | 'user' | 'messages') => void;
  setOperatorFullName: Dispatch<SetStateAction<string>>;
  setPendingSync: Dispatch<SetStateAction<PendingSync | null>>;
  setStatusFilter: Dispatch<SetStateAction<string>>;
  setSyncOrganizations: Dispatch<SetStateAction<string[]>>;
  setSyncScopeOpen: Dispatch<SetStateAction<boolean>>;
  setSyncText: Dispatch<SetStateAction<string>>;
  statusFilter: string;
  syncAbort: RefObject<AbortController | null>;
  syncMapped: (
    systemId: string,
    h: StorageRoot,
    baseSystems?: SystemRecord[],
    baseUsers?: UserRecord[],
    forceFull?: boolean,
    organization?: string,
    syncMode?: SyncMode
  ) => Promise<void>;
  system: SystemRecord | undefined;
  systems: SystemRecord[];
  users: UserRecord[];
  visible: UserRecord[];
};

/**
 * The page's remaining operator actions: starting and stopping Sync, the last results, the operator identity,
 * the user directory's page size and CSV export, and opening a user, messages, compliance, or an evidence folder.
 * The page calls this on every render, after the services these use, so each function sees that render's state,
 * as it did inside the page component.
 */
export function createPageActions(context: PageActionsContext) {
  const {
    accessMode,
    accountFilter,
    affiliationFilter,
    artifactFilter,
    effectiveSelected,
    emailFilter,
    mapFolder,
    orgFilter,
    pendingSyncBySystem,
    privTypeFilter,
    query,
    recognitionAliases,
    resetFilters,
    roleFilter,
    saarFilter,
    saveGenerations,
    setActiveUser,
    setArtifactFilter,
    setComplianceFilter,
    setDirectoryPageIndex,
    setDirectoryRowsPerPage,
    setLastResults,
    setMessagePreset,
    setModal,
    setOperatorFullName,
    setPendingSync,
    setStatusFilter,
    setSyncOrganizations,
    setSyncScopeOpen,
    setSyncText,
    statusFilter,
    syncAbort,
    syncMapped,
    system,
    systems,
    users,
    visible
  } = context;

  async function loadLastResults(systemId: string, announce: boolean) {
    const root = rootFor(systemId),
      request = outlookRequest(systemId);
    if (!systemId || !root || !isPortableRoot(root) || !request) return;
    const saved = await readLastResults(request, systemId, root.systemId),
      inMemory = pendingSyncBySystem.current.has(systemId),
      syncCurrent =
        !!saved.sync &&
        (inMemory ||
          (await recordsFingerprint(systems, users, recognitionAliases, systemId, sha256Hex)) ===
            saved.sync.baseStateHash);
    if (saved.sync && syncCurrent && !inMemory) {
      const review = restoredSyncReview(saved.sync, root, saveGenerations.current(systemId));
      pendingSyncBySystem.current.set(systemId, review);
      setPendingSync(review);
    }
    setLastResults({ ...saved, syncCurrent, systemId });
    const key = `${systemId}:${saved.sync?.savedAtUtc}:${saved.reconciliation?.savedAtUtc}`,
      message = announce && !inMemory ? lastResultsNotice(saved, syncCurrent) : '';
    if (message && !lastResultsNoticed.has(key)) {
      lastResultsNoticed.add(key);
      notify(message, 'info', 'Saved Results Available');
    }
  }

  async function discardLastResult(kind: LastResultKind) {
    const request = outlookRequest(effectiveSelected);
    if (request) await clearLastResult(request, kind).catch(() => undefined);
    setLastResults(current => current && { ...current, [kind]: null });
  }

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
    const result = (await response.json()) as {
      user?: unknown;
      fullName?: unknown;
      actor?: unknown;
    };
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

  async function sync(forceFull = false, organization?: string, syncMode: SyncMode = 'daily') {
    let systemId = effectiveSelected,
      h = rootFor(systemId);
    if (!h) {
      const mapped = await mapFolder(systemId);
      if (!mapped) return;
      h = mapped.handle;
      systemId = mapped.systemId;
    }
    await syncMapped(systemId, h, systems, users, forceFull, organization, syncMode);
  }

  async function openSyncScope() {
    let systemId = effectiveSelected,
      h = rootFor(systemId);
    if (!h) {
      const mapped = await mapFolder(systemId);
      if (!mapped) return;
      h = mapped.handle;
      systemId = mapped.systemId;
    }
    try {
      setSyncOrganizations(
        isPortableRoot(h)
          ? await organizationFolderNames(h)
          : Array.from(
              new Set(
                users.filter(user => user.systemId === systemId).map(user => user.organization)
              )
            ).sort()
      );
      setModal(null);
      setSyncScopeOpen(true);
    } catch (error) {
      await showOperationalError('Sync scope could not be loaded.', error, systemId, {
        fallback: 'The organization folder list could not be read.'
      });
    }
  }

  function stopSync() {
    syncAbort.current?.abort();
    setSyncText('Stopping…');
  }

  function showCompliance(value: string) {
    resetFilters();
    setComplianceFilter(value);
  }

  function changeDirectoryPageSize(value: number) {
    setDirectoryRowsPerPage(directoryPageSize(value));
    setDirectoryPageIndex(0);
  }

  function exportDirectoryCsv() {
    if (!system) return;
    const asOf = new Date(),
      result = filteredDirectoryCsvRows(visible, system, asOf);
    if (!result.rowCount) {
      notify('No users match the selected User Directory filters.', 'info', 'Nothing to Export');
      return;
    }
    const link = document.createElement('a'),
      url = URL.createObjectURL(new Blob([result.csv], { type: 'text/csv;charset=utf-8' }));
    link.href = url;
    link.download = `${safeFilePart(system.name, 80)}_${orgFilter === 'All organizations' ? '' : `${safeFilePart(orgFilter, 60)}_`}Compliance_${calendarDateIn(asOf, complianceTimeZoneFor(system.id)).replaceAll('-', '')}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    notify(
      `${result.rowCount} user${result.rowCount === 1 ? ' was' : 's were'} exported, one per row. ${result.notCompliant} ${result.notCompliant === 1 ? 'is' : 'are'} not compliant.`,
      'success',
      'CSV Export Complete'
    );
    void appendAudit(
      `EXPORT FILTERED USER DIRECTORY CSV: system ${system.name}; user status ${accountFilter}; Official Email ${emailFilter}; SAAR ${saarFilter}; storage organization ${orgFilter}; affiliated organization ${affiliationFilter}; role ${roleFilter}; privileged type ${privTypeFilter}; artifact ${artifactFilter}; status ${statusFilter}; search ${query.trim() ? 'applied' : 'none'}; ${result.rowCount} users; ${result.notCompliant} not compliant`,
      system.id
    ).then(warnAuditFailure);
  }

  function openUser(u: UserRecord) {
    setActiveUser(u);
    setModal('user');
  }

  function openMessages(state: NotificationState) {
    if (accessMode === 'read-only') {
      setStatusFilter(state);
      setArtifactFilter('All artifacts');
      setDirectoryPageIndex(0);
      return;
    }
    setMessagePreset(state);
    setModal('messages');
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

  return {
    loadLastResults,
    discardLastResult,
    saveOperatorIdentity,
    sync,
    openSyncScope,
    stopSync,
    showCompliance,
    changeDirectoryPageSize,
    exportDirectoryCsv,
    openUser,
    openMessages,
    openEvidenceLocation
  };
}
