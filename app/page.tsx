'use client';
import { lazy, useCallback, useEffect, useMemo, useState, Suspense } from 'react';
import { SystemRulesSummary } from './components/SystemRulesSummary.tsx';
import { ComplianceTrendChart } from './components/ComplianceTrendChart.tsx';
import { recordComplianceHistory } from './application/compliance-trend.ts';

import { LiveProcessingStatus } from './components/LiveProcessingStatus.tsx';
import { useProcessingStatus } from './hooks/useProcessingStatus.ts';
import { useRecoveryCenter } from './hooks/useRecoveryCenter.ts';
import { AccessModeGate, OperatorIdentityGate, SessionLock } from './components/SessionPanels.tsx';
import { LastLogonNotice } from './components/LastLogonNotice.tsx';
import { useLastLogonNotice } from './hooks/useLastLogonNotice.ts';
import { LegacyWorkspaceRecoveryPanel } from './components/LegacyWorkspaceRecoveryPanel.tsx';
import { ReadOnlyRecoveryPanel } from './components/ReadOnlyRecoveryPanel.tsx';

import { AccessibleModal } from './components/AccessibleModal.tsx';
import { ConfirmationCenter } from './components/ConfirmationCenter.tsx';
import { NotificationCenter } from './components/NotificationCenter.tsx';
import type { SessionChangeSummary } from './components/SessionChangeIndicator.tsx';
import { OperatorDashboardHeader } from './components/OperatorDashboardHeader.tsx';
import { configureRecognitionAliasBridge } from './components/RenamerReview.tsx';
import type { RestoreCandidate, RestoreDrillResult } from './components/RecoveryPanel.tsx';
import { SyncScopeModal } from './components/TrackerViewParts.tsx';
import { OutlookIntakePanel } from './components/OutlookIntakePanel.tsx';
import { normalizeAffiliatedOrganizations } from './lib/affiliated-organization-utils.ts';
import { sha256Hex } from './application/backup-utils.ts';

import { csvRows } from './application/csv-utils.ts';
import { installGlobalErrorReporting } from './lib/error-report-events.ts';

import { type NotificationState } from './application/notification-utils.ts';
import { startPortablePresenceHeartbeat } from './lib/portable-request-utils.ts';
import { normalizePrivilegedTypes } from './lib/privileged-type-utils.ts';
import {
  changeSessionValue,
  createSessionRuntime,
  recordProcessing
} from './services/session-runtime.ts';
import { accessModeCanWrite, automaticSaveAllowed, type AccessMode } from './lib/session-utils.ts';
import { registerSystemRequirementPolicies } from './domain/user-requirements.ts';
import { applicationVersion, complianceRuleSetVersion } from './lib/version.ts';
import { type ReconciliationIssue } from './application/workflow-utils.ts';
import type { RecognitionAlias, SystemRecord, UserRecord } from './domain/tracker-models.ts';

import { registerSystemTimeZones } from './lib/compliance-time-zone.ts';
import { dashboardStats } from './application/dashboard-stats.ts';
import { StorageHealthCard } from './components/StorageHealthCard.tsx';
import { type PageModal } from './components/dialog-labels.ts';
import { ComplianceStatTiles } from './components/ComplianceStatTiles.tsx';
import { SaveGenerations } from './application/sync-review-guard.ts';
import { SystemCommitPayloadCache } from './application/system-commit-service.ts';
import type {
  AuditView,
  PendingSync,
  StorageHealth
} from './application/tracker-workflow-types.ts';
import { type ReadOnlyRecovery } from './application/read-only-recovery.ts';
import { isOfflineSnapshotSystem } from './application/offline-snapshot.ts';
import { type LastResultsState } from './components/LastResultsPanel.tsx';
import { recordedEvidenceKeys } from './lib/evidence-signature.ts';

import { launcherPost } from './infrastructure/launcher-session-client.ts';
import { type OperatorDirectoryEntry } from './infrastructure/portable-contracts.ts';
import {
  appendAudit,
  currentActor,
  isPortableRoot,
  portableRequest,
  reportOperationalError,
  rootFor,
  trackerWindow
} from './services/storage-session.ts';
import { warnAuditFailure } from './services/system-storage.ts';
import { outlookRequest, uid } from './services/page-helpers.ts';
import { type ReportPreset } from './services/report-presets.ts';
import { createAccessModeSession } from './services/access-mode-session.ts';
import { createNotificationDrafts } from './services/notification-drafts.ts';
import { watchSessionChanges } from './services/session-change-watch.ts';
import { scheduleBackgroundSave } from './services/background-save.ts';
import { watchLeaseAndIdle } from './services/lease-watch.ts';
import { restoreSavedMappings } from './services/startup-restore.ts';
import { createFolderMapping } from './services/folder-mapping.ts';
import { createReconciliationSession } from './services/reconciliation-session.ts';
import { createUserRecordSession } from './services/user-record-session.ts';
import { createSystemRecordSession } from './services/system-record-session.ts';
import { createWorkspacePublication } from './services/workspace-publication.ts';
import { createSessionShutdown } from './services/session-shutdown.ts';
import { createSessionLifecycle } from './services/session-lifecycle.ts';
import {
  createStorageRecoverySession,
  type LegacyRecovery
} from './services/storage-recovery-session.ts';
import { createStorageMaintenanceSession } from './services/storage-maintenance-session.ts';
import { createSyncSession } from './services/sync-session.ts';
import { PageModals, preloadPopupWindows } from './components/PageModals.tsx';
import { useDirectoryState, useDirectoryView } from './hooks/useDirectoryState.ts';
import { UserDirectory } from './components/UserDirectory.tsx';
import { useDisplayPreferences } from './hooks/useDisplayPreferences.ts';
import { useSyncJobCheckpoint } from './hooks/useSyncJobCheckpoint.ts';
import { createLastResultsSession } from './services/last-results-session.ts';
import { createSyncEvidenceReaders, createSyncLaunch } from './services/sync-launch.ts';
import { exportFilteredDirectoryCsv } from './services/directory-export.ts';
const RecoveryCenterLayer = lazy(() =>
  import('./components/OperationalPanels.tsx').then(module => ({
    default: module.RecoveryCenterLayer
  }))
);
const starterSystems: SystemRecord[] = [];
const starterUsers: UserRecord[] = [];
export default function Home() {
  useEffect(() => {
    const idle = (
      globalThis as {
        requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      }
    ).requestIdleCallback;
    if (idle) {
      idle(preloadPopupWindows, { timeout: 5000 });
      return;
    }
    const timer = setTimeout(preloadPopupWindows, 2000);
    return () => clearTimeout(timer);
  }, []);
  const [systems, setSystems] = useState<SystemRecord[]>(starterSystems),
    [users, setUsers] = useState<UserRecord[]>(starterUsers),
    [recognitionAliases, setRecognitionAliases] = useState<RecognitionAlias[]>([]),
    [selected, setSelected] = useState(''),
    [reportPreset, setReportPreset] = useState<ReportPreset>(),
    [statusOrganization, setStatusOrganization] = useState('');
  const [modal, setModal] = useState<PageModal | null>(null),
    [activeUser, setActiveUser] = useState<UserRecord | null>(null),
    [pendingSync, setPendingSync] = useState<PendingSync | null>(null),
    [syncOrganizations, setSyncOrganizations] = useState<string[]>([]),
    [restoreCandidates, setRestoreCandidates] = useState<RestoreCandidate[]>([]),
    [restoreLoading, setRestoreLoading] = useState(false),
    [restoreSaving, setRestoreSaving] = useState(false),
    [restoreDrill, setRestoreDrill] = useState<RestoreDrillResult | null>(null),
    [restoreDrillLoading, setRestoreDrillLoading] = useState(false),
    [auditView, setAuditView] = useState<AuditView | null>(null),
    [auditLoading, setAuditLoading] = useState(false),
    [auditError, setAuditError] = useState(''),
    [operatorDirectory, setOperatorDirectory] = useState<OperatorDirectoryEntry[]>([]),
    [operatorDirectoryLoading, setOperatorDirectoryLoading] = useState(false),
    [operatorDirectoryError, setOperatorDirectoryError] = useState(''),
    [messagePreset, setMessagePreset] = useState<NotificationState>('Missing'),
    [reconciliationIssues, setReconciliationIssues] = useState<ReconciliationIssue[]>([]),
    [reconciliationLoading, setReconciliationLoading] = useState(false),
    [reconciliationError, setReconciliationError] = useState(''),
    [folderNames, setFolderNames] = useState<Record<string, string>>({}),
    [syncText, setSyncText] = useState('Sync'),
    [hydrated, setHydrated] = useState(false);
  const { dark, setDark, colorScheme, setColorScheme, restoreDisplayPreferences } =
    useDisplayPreferences(hydrated);
  const directoryState = useDirectoryState(hydrated),
    {
      setStatusFilter,
      setArtifactFilter,
      setDirectoryPageIndex,
      restoreDirectoryPreferences,
      resetFilters,
      showCompliance
    } = directoryState;
  const [accessMode, setAccessMode] = useState<AccessMode>('unselected'),
    [sessionState, setSessionState] = useState<
      'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked'
    >('unmapped'),
    [sessionMessage, setSessionMessage] = useState(''),
    [syncRunning, setSyncRunning] = useState(false),
    [syncScopeOpen, setSyncScopeOpen] = useState(false);
  const [operatorFullName, setOperatorFullName] = useState(
    () => trackerWindow().__operatorFullName ?? ''
  );
  const { lastLogonNotice, presentLastLogon, closeLastLogon } = useLastLogonNotice(systems);
  const {
    processing,
    processingLive,
    setProcessing,
    startProcessing,
    updateProcessing,
    finishProcessing,
    failProcessing,
    operationHistory,
    clearOperationHistory
  } = useProcessingStatus();
  const [sessionChangeSummary, setSessionChangeSummary] = useState<SessionChangeSummary>({
    state: 'unavailable'
  });
  const [storageHealth, setStorageHealth] = useState<Record<string, StorageHealth>>({});
  function updateHealth(systemId: string, update: Partial<StorageHealth>) {
    setStorageHealth(current => ({
      ...current,
      [systemId]: { ...(current[systemId] ?? { status: 'unmapped' }), ...update }
    }));
  }
  const [reconciliationReportGenerating, setReconciliationReportGenerating] = useState(false),
    [reconciliationReportStatus, setReconciliationReportStatus] = useState(''),
    [reconciliationSavedAt, setReconciliationSavedAt] = useState(''),
    [lastResults, setLastResults] = useState<LastResultsState | null>(null);
  const [legacyRecovery, setLegacyRecovery] = useState<LegacyRecovery | null>(null);
  const [readOnlyRecovery, setReadOnlyRecovery] = useState<ReadOnlyRecovery | null>(null);
  // Values fixed for the life of the page are created once by a lazy initializer, so nothing reads a ref or calls
  // an impure function while rendering.
  const [sessionId] = useState(uid),
    [openedAt] = useState(Date.now),
    [systemPayloadCache] = useState(() => new SystemCommitPayloadCache()),
    [saveGenerations] = useState(() => new SaveGenerations()),
    [runtime] = useState(() => createSessionRuntime(openedAt));
  const {
    lastActivity,
    processingRunning,
    shutdownStarted,
    mappingRestoreStarted,
    syncAbort,
    syncInProgress,
    leaseRenewPending,
    idleDisconnectPending,
    syncCheckpointWriteKey,
    pendingSyncBySystem,
    committedStateHashes,
    publicationBySystem,
    syncDigests
  } = runtime;
  useEffect(
    () =>
      installGlobalErrorReporting(async (context, error) => {
        await reportOperationalError(context, error, trackerWindow().__activeSystemId, {
          audit: false
        });
      }),
    []
  );
  useEffect(() => {
    queueMicrotask(() => {
      restoreDisplayPreferences();
      restoreDirectoryPreferences();
      setHydrated(true);
    });
  }, [restoreDisplayPreferences, restoreDirectoryPreferences]);
  useEffect(() => {
    if (!hydrated || !trackerWindow().__portableHost) return;
    return startPortablePresenceHeartbeat(() => launcherPost('/api/presence', true));
  }, [hydrated]);
  useSyncJobCheckpoint({
    hydrated,
    pendingSync,
    processing,
    selected,
    sessionState,
    setSessionMessage,
    syncCheckpointWriteKey
  });
  // Register each system's time zone and evidence requirements before any status is computed from these systems.
  const systemsById = useMemo(() => {
    registerSystemTimeZones(systems);
    registerSystemRequirementPolicies(systems);
    return new Map(systems.map(item => [item.id, item]));
  }, [systems]);
  const effectiveSelected = systems.some(s => s.id === selected && !s.archived)
    ? selected
    : (systems.find(s => !s.archived)?.id ?? selected);
  const system = systemsById.get(effectiveSelected);
  const systemUsers = useMemo(
    () => users.filter(u => u.systemId === effectiveSelected),
    [users, effectiveSelected]
  );
  const orgs = useMemo(
    () => Array.from(new Set(systemUsers.map(u => u.organization))).sort(),
    [systemUsers]
  );
  const affiliatedOrganizations = useMemo(
    () =>
      normalizeAffiliatedOrganizations(systemUsers.flatMap(u => u.affiliatedOrganizations)).sort(
        (a, b) => a.localeCompare(b)
      ),
    [systemUsers]
  );
  const privilegedTypes = useMemo(
    () => normalizePrivilegedTypes(systemUsers.flatMap(u => u.privilegedTypes)).sort(),
    [systemUsers]
  );
  const {
    activateReadOnlyRecovery,
    offerLegacyWorkspaceRecovery,
    completeLegacyWorkspaceRecovery,
    continueReadOnlyAfterLegacyRecovery,
    recordVerificationRecovery,
    applyVerifiedSystemManifest
  } = createStorageRecoverySession({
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
  });
  const systemCommitState = useCallback(
    (
      nextSystems: SystemRecord[],
      nextUsers: UserRecord[],
      systemId: string,
      nextAliases = recognitionAliases
    ) =>
      systemPayloadCache.getState(
        nextSystems,
        nextUsers,
        systemId,
        { hashState: sha256Hex, buildCsv: csvRows },
        nextAliases
      ),
    [systemPayloadCache, recognitionAliases]
  );
  function systemCommitPayload(
    nextSystems: SystemRecord[],
    nextUsers: UserRecord[],
    systemId: string,
    nextAliases = recognitionAliases
  ) {
    return systemPayloadCache.get(
      nextSystems,
      nextUsers,
      systemId,
      { hashState: sha256Hex, buildCsv: csvRows },
      nextAliases
    );
  }
  const { writeSystemManifest, saveRecognitionAliases, publishSystemWorkspace } =
    createWorkspacePublication({
      applyVerifiedSystemManifest,
      committedStateHashes,
      effectiveSelected,
      publicationBySystem,
      recognitionAliases,
      saveGenerations,
      setRecognitionAliases,
      setUsers,
      storageHealth,
      systemCommitPayload,
      systemCommitState,
      systems,
      updateHealth,
      users
    });
  configureRecognitionAliasBridge({
    aliases: recognitionAliases,
    users,
    operator: currentActor(),
    save: saveRecognitionAliases
  });
  const {
    runQueuedEvidenceMoves,
    publishForShutdown,
    releaseLeaseForShutdown,
    disconnectForInactivity,
    prepareShutdown
  } = createSessionShutdown({
    accessMode,
    idleDisconnectPending,
    publicationBySystem,
    publishSystemWorkspace,
    sessionId,
    sessionState,
    setSessionMessage,
    setSessionState,
    setSystems,
    setUsers,
    shutdownStarted,
    syncAbort,
    systems,
    users,
    writeSystemManifest
  });
  const { loadLastResults, rememberSyncReview, discardLastResult } = createLastResultsSession({
    effectiveSelected,
    pendingSyncBySystem,
    recognitionAliases,
    saveGenerations,
    setLastResults,
    setPendingSync,
    systems,
    users
  });
  // Reopens the saved Sync review only while the records still match the ones it was built from.
  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    if (hydrated && sessionState === 'active' && accessModeCanWrite(accessMode))
      void loadLastResults(selected, true).catch(() => undefined);
  }, [hydrated, selected, sessionState, accessMode]);
  /* eslint-enable react-hooks/exhaustive-deps */
  // The state values in this dependency list intentionally refresh the lease timer's backup snapshot.
  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(
    () =>
      watchLeaseAndIdle({
        accessMode,
        disconnectForInactivity,
        idleDisconnectPending,
        lastActivity,
        leaseRenewPending,
        processingRunning,
        publicationBySystem,
        sessionId,
        sessionState,
        setSessionMessage,
        setSessionState,
        syncAbort,
        syncInProgress
      }),
    [accessMode, sessionId, sessionState, systems, users]
  );
  /* eslint-enable react-hooks/exhaustive-deps */
  // Processing time never counts as idle time: the idle clock restarts when a long process finishes.
  useEffect(() => {
    recordProcessing(runtime, processing?.state === 'running');
  }, [processing, runtime]);
  // This effect intentionally runs once after hydration. It restores mappings and records only;
  // Sync remains an explicit operator action. Full Access is activated only after database,
  // backup, and audit integrity pass the startup health check.
  useEffect(() => {
    if (
      !hydrated ||
      accessMode === 'unselected' ||
      !trackerWindow().__portableHost ||
      !changeSessionValue(mappingRestoreStarted, true)
    )
      return;
    void restoreSavedMappings({
      accessMode,
      activateReadOnlyRecovery,
      applyVerifiedSystemManifest,
      lastActivity,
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
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accessMode, hydrated, sessionId]);
  // Persist only the actively leased system.
  useEffect(
    () =>
      scheduleBackgroundSave({
        accessMode,
        hydrated,
        selected,
        sessionState,
        setSessionMessage,
        setSessionState,
        syncRunning,
        systems,
        updateHealth,
        users,
        writeSystemManifest
      }),
    // writeSystemManifest is component-scoped; the explicit state inputs below define when a background save is required.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [accessMode, hydrated, systems, users, recognitionAliases, sessionState, selected, syncRunning]
  );
  // Evidence already recorded for a user stays accepted; Sync applies a system's digital-signature setting only to new evidence.
  const recordedEvidence = useMemo(() => recordedEvidenceKeys(users), [users]);
  const { readSaarOnce, hashPdfOnce, syncSignatureRequirement } = createSyncEvidenceReaders({
    recordedEvidence,
    syncDigests
  });
  const directoryView = useDirectoryView(directoryState, {
      users,
      systemsById,
      effectiveSelected,
      orgs,
      affiliatedOrganizations,
      privilegedTypes
    }),
    { visible } = directoryView;
  const recoveryRoot = rootFor(effectiveSelected),
    recoveryRequest =
      recoveryRoot && isPortableRoot(recoveryRoot)
        ? (action: string, init?: RequestInit) => portableRequest(recoveryRoot, action, init)
        : undefined;
  const recovery = useRecoveryCenter({
    request: recoveryRequest,
    system: system ? { id: system.id, name: system.name } : undefined,
    canWrite: accessModeCanWrite(accessMode) && sessionState === 'active',
    operator: currentActor(),
    applicationVersion,
    ruleSetVersion: complianceRuleSetVersion,
    onManifestRestored: value => applyVerifiedSystemManifest(effectiveSelected, value),
    onAudit: async action => warnAuditFailure(await appendAudit(action, effectiveSelected)),
    onError: async (context, error, fallback) =>
      (await reportOperationalError(context, error, effectiveSelected, { audit: false, fallback }))
        .message
  });
  const health =
      storageHealth[effectiveSelected] ??
      ({ status: rootFor(effectiveSelected) ? 'healthy' : 'unmapped' } as StorageHealth),
    snapshotView = isOfflineSnapshotSystem(effectiveSelected);
  useEffect(
    () =>
      watchSessionChanges({
        accessMode,
        committedStateHashes,
        effectiveSelected,
        hydrated,
        sessionState,
        setSessionChangeSummary,
        storageHealth,
        systemCommitState,
        systems,
        users
      }),
    [
      hydrated,
      effectiveSelected,
      systems,
      users,
      recognitionAliases,
      sessionState,
      accessMode,
      storageHealth,
      systemCommitState,
      committedStateHashes
    ]
  );
  useEffect(() => {
    trackerWindow().__activeSystemId = effectiveSelected;
  }, [effectiveSelected]);
  // Tiles summarize the whole selected system so directory filters never change them.
  const stats = useMemo(
    () =>
      dashboardStats(
        systemUsers.filter(u => !u.disabled && !systemsById.get(u.systemId)?.archived)
      ),
    [systemUsers, systemsById]
  );
  // The trend chart follows the User Directory filters; disabled users are never counted.
  const trendUsers = useMemo(() => visible.filter(u => !u.disabled), [visible]);
  // Manifest v10: while this session may save automatically (Full Access, active, not mid-Sync), record each active
  // user's compliance changes in the selected system. Nothing is written when no state changed.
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
  }, [users, hydrated, sessionState, syncRunning, accessMode, system, effectiveSelected]);
  const { saveOperatorIdentity, chooseAccessMode, switchAccessMode, openOrganizationStatusFile } =
    createAccessModeSession({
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
    });
  // prepareShutdown closes over the same current values listed below.
  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    const requested = (event: Event) => {
        event.preventDefault();
        void prepareShutdown((event as CustomEvent<{ reason?: string }>).detail?.reason || 'idle');
      },
      closing = () => {
        void prepareShutdown('browser window closed');
      };
    window.addEventListener('tracker-shutdown-request', requested);
    window.addEventListener('pagehide', closing);
    return () => {
      window.removeEventListener('tracker-shutdown-request', requested);
      window.removeEventListener('pagehide', closing);
    };
  }, [accessMode, systems, users, recognitionAliases, sessionId, sessionState]);
  /* eslint-enable react-hooks/exhaustive-deps */
  const { mapFolder } = createFolderMapping({
    accessMode,
    activateReadOnlyRecovery,
    effectiveSelected,
    lastActivity,
    offerLegacyWorkspaceRecovery,
    presentLastLogon,
    publishSystemWorkspace,
    recordVerificationRecovery,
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
    users,
    writeSystemManifest
  });
  const { selectInformationSystem, updateInformationSystem, deleteInformationSystem } =
    createSystemRecordSession({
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
    });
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
  const { recordNotificationDraft, prepareIndividualNotificationDraft } = createNotificationDrafts({
    activeUser,
    setActiveUser,
    setUsers,
    systems,
    users,
    writeSystemManifest
  });
  const { saveUser, editUserInformation, deleteUserRecord, openEvidenceLocation } =
    createUserRecordSession({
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
    });
  const { openReconciliation, generateReconciliationReport } = createReconciliationSession({
    effectiveSelected,
    failProcessing,
    finishProcessing,
    reconciliationError,
    reconciliationIssues,
    reconciliationLoading,
    setLastResults,
    setModal,
    setReconciliationError,
    setReconciliationIssues,
    setReconciliationLoading,
    setReconciliationReportGenerating,
    setReconciliationReportStatus,
    setReconciliationSavedAt,
    startProcessing,
    system,
    updateProcessing,
    users
  });
  const { openLocalWorkspace, commitSession, logOff, endBlockedSession, reconnect } =
    createSessionLifecycle({
      accessMode,
      activateReadOnlyRecovery,
      applyVerifiedSystemManifest,
      effectiveSelected,
      failProcessing,
      finishProcessing,
      lastActivity,
      publishForShutdown,
      publishSystemWorkspace,
      recordVerificationRecovery,
      releaseLeaseForShutdown,
      runQueuedEvidenceMoves,
      sessionId,
      sessionState,
      setModal,
      setSessionChangeSummary,
      setSessionMessage,
      setSessionState,
      shutdownStarted,
      startProcessing,
      syncAbort,
      syncInProgress,
      updateHealth,
      updateProcessing
    });
  const {
    openRestore,
    runRestoreDrill,
    restoreBackup,
    verifyStorage,
    openAuditLog,
    openOperatorDirectory,
    downloadAuditAnchor
  } = createStorageMaintenanceSession({
    accessMode,
    auditView,
    effectiveSelected,
    failProcessing,
    finishProcessing,
    lastActivity,
    readOnlyRecovery,
    recognitionAliases,
    recordVerificationRecovery,
    restoreCandidates,
    sessionId,
    setAccessMode,
    setAuditError,
    setAuditLoading,
    setAuditView,
    setModal,
    setOperatorDirectory,
    setOperatorDirectoryError,
    setOperatorDirectoryLoading,
    setReadOnlyRecovery,
    setRecognitionAliases,
    setRestoreCandidates,
    setRestoreDrill,
    setRestoreDrillLoading,
    setRestoreLoading,
    setRestoreSaving,
    setSelected,
    setSessionMessage,
    setSessionState,
    setSyncText,
    setSystems,
    setUsers,
    startProcessing,
    storageHealth,
    system,
    systems,
    updateHealth,
    updateProcessing,
    users,
    writeSystemManifest
  });
  const pendingCleanupCount = pendingSync
      ? pendingSync.archiveCandidates.length +
        pendingSync.zipCandidates.length +
        pendingSync.reworkCandidates.length +
        pendingSync.collisionCandidates.length
      : 0,
    directoryAsOf = new Date(),
    canWrite = accessModeCanWrite(accessMode) && sessionState === 'active',
    displayedSessionSummary: SessionChangeSummary =
      processing?.state === 'running' && processing.title === 'Commit Session'
        ? {
            ...sessionChangeSummary,
            state: 'committing',
            message: processing.detail ?? processing.phase
          }
        : sessionChangeSummary;
  const { syncMapped, applyVerifiedSync } = createSyncSession({
    effectiveSelected,
    failProcessing,
    finishProcessing,
    hashPdfOnce,
    lastActivity,
    pendingSync,
    pendingSyncBySystem,
    readSaarOnce,
    recognitionAliases,
    rememberSyncReview,
    saveGenerations,
    setModal,
    setPendingSync,
    setProcessing,
    setSelected,
    setSessionMessage,
    setSessionState,
    setSyncRunning,
    setSyncText,
    setSystems,
    setUsers,
    startProcessing,
    syncAbort,
    syncDigests,
    syncInProgress,
    syncSignatureRequirement,
    systems,
    updateHealth,
    updateProcessing,
    users,
    writeSystemManifest
  });
  const { sync, openSyncScope, stopSync } = createSyncLaunch({
    effectiveSelected,
    mapFolder,
    setModal,
    setSyncOrganizations,
    setSyncScopeOpen,
    setSyncText,
    syncAbort,
    syncMapped,
    systems,
    users
  });
  useEffect(() => {
    const startAnotherSync = () => void openSyncScope();
    window.addEventListener('tracker:start-another-sync', startAnotherSync);
    return () => window.removeEventListener('tracker:start-another-sync', startAnotherSync);
  });
  const exportDirectoryCsv = () =>
    exportFilteredDirectoryCsv(system, visible, { ...directoryState, ...directoryView });
  return (
    <main
      className={['app', dark ? 'dark' : '', accessMode === 'read-only' ? 'read-only-mode' : '']
        .filter(Boolean)
        .join(' ')}
    >
      <a className="skip-link" href="#user-directory">
        Skip to User Directory
      </a>
      <OperatorDashboardHeader
        dark={dark}
        onToggleTheme={() => setDark(!dark)}
        accessMode={accessMode}
        sessionState={sessionState}
        syncRunning={syncRunning}
        canWrite={canWrite}
        portableHost={Boolean(trackerWindow().__portableHost)}
        systems={systems}
        system={system}
        selectedSystemId={effectiveSelected}
        folderName={folderNames[effectiveSelected]}
        version={applicationVersion}
        syncText={syncText}
        pendingCleanupCount={pendingCleanupCount}
        storageStatus={health.status}
        sessionChanges={displayedSessionSummary}
        onMap={() => void mapFolder()}
        onSync={() => void openSyncScope()}
        onStopSync={stopSync}
        onCleanup={() => setModal('sync-review')}
        onCommit={() => void commitSession()}
        onLogOff={() => void logOff()}
        onSelectSystem={systemId => void selectInformationSystem(systemId)}
        onManageSystems={() => setModal('systems')}
        onManageOrganizations={() => setModal('organizations')}
        onContacts={() => setModal('contacts')}
        onArchivedSystems={() => setModal('archived')}
        onUnarchive={() => setModal('unarchive')}
        onOperatorDirectory={() => void openOperatorDirectory()}
        onReconciliation={() => void openReconciliation()}
        onLastResults={() => {
          setModal('last-results');
          void loadLastResults(effectiveSelected, false).catch(() => undefined);
        }}
        onAuditLog={() => void openAuditLog()}
        onOpenWorkspace={() => void openLocalWorkspace()}
        onColorScheme={() => setModal('colors')}
        onRestore={() => void openRestore()}
        onComplianceSnapshot={() => {
          setReportPreset(undefined);
          setModal('report');
        }}
        onSwitchAccess={() => void switchAccessMode()}
        switchAccessDisabled={
          syncRunning || sessionState !== 'active' || !rootFor(effectiveSelected)
        }
      />
      <StorageHealthCard
        health={health}
        snapshot={snapshotView}
        canVerify={canWrite}
        verifyDisabled={
          !rootFor(effectiveSelected) || health.status === 'saving' || health.status === 'checking'
        }
        onVerify={() => void verifyStorage()}
      />
      {!snapshotView && (
        <Suspense fallback={null}>
          <RecoveryCenterLayer
            recovery={recovery}
            canWrite={canWrite}
            disabled={syncRunning || !recoveryRequest || !trackerWindow().__portableHost}
            onRetrySync={() => void openSyncScope()}
          />
        </Suspense>
      )}
      <LiveProcessingStatus
        source={processingLive}
        history={operationHistory}
        onDismiss={() => setProcessing(null)}
        onClearHistory={clearOperationHistory}
      />
      <ComplianceStatTiles
        stats={stats}
        system={system}
        effectiveSelected={effectiveSelected}
        showCompliance={showCompliance}
        openMessages={openMessages}
      />
      {system && (
        <SystemRulesSummary
          systemId={system.id}
          systemName={system.name}
          canEdit={canWrite && !snapshotView}
          onEdit={() => setModal('systems')}
        />
      )}
      <ComplianceTrendChart
        users={trendUsers}
        filtered={trendUsers.length !== stats.activeUsers}
        statusFile={Boolean(snapshotView)}
      />
      {accessMode !== 'unselected' && !snapshotView && (
        <section className="mode-switch">
          <button
            className="secondary"
            disabled={syncRunning || sessionState !== 'active' || !rootFor(effectiveSelected)}
            onClick={() => void switchAccessMode()}
          >
            {accessMode === 'full' ? 'Switch to Read-Only Access' : 'Switch to Full Access'}
          </button>
        </section>
      )}
      <UserDirectory
        directory={{ ...directoryState, ...directoryView }}
        {...{
          system,
          systemUsers,
          canWrite,
          effectiveSelected,
          orgs,
          affiliatedOrganizations,
          privilegedTypes,
          directoryAsOf,
          setModal,
          exportDirectoryCsv,
          openUser
        }}
      />
      {canWrite && syncScopeOpen && (
        <AccessibleModal label="Choose Sync Scope" onClose={() => setSyncScopeOpen(false)}>
          <SyncScopeModal
            organizations={syncOrganizations}
            hasPendingResults={!!pendingSync}
            outlook={
              <OutlookIntakePanel
                systemId={effectiveSelected}
                users={users}
                request={outlookRequest(effectiveSelected)}
              />
            }
            onStart={(forceFull, organization, syncMode) => {
              setSyncScopeOpen(false);
              void sync(forceFull, organization, syncMode);
            }}
          />
        </AccessibleModal>
      )}
      {trackerWindow().__portableHost && trackerWindow().__windowsUser && !operatorFullName ? (
        <OperatorIdentityGate
          windowsUser={trackerWindow().__windowsUser!}
          onSave={saveOperatorIdentity}
        />
      ) : (
        accessMode === 'unselected' && (
          <AccessModeGate
            onReadOnly={() => chooseAccessMode('read-only')}
            onFull={() => chooseAccessMode('full')}
            onOpenSnapshot={openOrganizationStatusFile}
          />
        )
      )}
      {modal && (
        <PageModals
          {...{
            modal,
            setModal,
            accessMode,
            sessionState,
            canWrite,
            system,
            systems,
            setSystems,
            users,
            setUsers,
            systemUsers,
            orgs,
            effectiveSelected,
            folderNames,
            activeUser,
            openUser,
            mapFolder,
            updateInformationSystem,
            deleteInformationSystem,
            statusOrganization,
            setStatusOrganization,
            reportPreset,
            setReportPreset,
            messagePreset,
            recordNotificationDraft,
            processing,
            setProcessing,
            writeSystemManifest,
            saveUser,
            editUserInformation,
            deleteUserRecord,
            openEvidenceLocation,
            prepareIndividualNotificationDraft,
            reconciliationIssues,
            setReconciliationIssues,
            reconciliationLoading,
            setReconciliationLoading,
            reconciliationError,
            setReconciliationError,
            reconciliationReportGenerating,
            reconciliationReportStatus,
            setReconciliationReportStatus,
            reconciliationSavedAt,
            setReconciliationSavedAt,
            openReconciliation,
            generateReconciliationReport,
            lastResults,
            discardLastResult,
            pendingSync,
            pendingCleanupCount,
            applyVerifiedSync,
            restoreCandidates,
            restoreLoading,
            restoreSaving,
            restoreDrill,
            restoreDrillLoading,
            runRestoreDrill,
            restoreBackup,
            auditView,
            auditLoading,
            auditError,
            downloadAuditAnchor,
            colorScheme,
            setColorScheme,
            operatorDirectory,
            operatorDirectoryLoading,
            operatorDirectoryError
          }}
        />
      )}
      <NotificationCenter />
      <ConfirmationCenter />
      {legacyRecovery && (
        <LegacyWorkspaceRecoveryPanel
          storageId={legacyRecovery.storageId}
          logicalSystemId={legacyRecovery.logicalSystemId}
          status={legacyRecovery.status}
          onRecovered={completeLegacyWorkspaceRecovery}
          onContinueReadOnly={continueReadOnlyAfterLegacyRecovery}
        />
      )}{' '}
      {readOnlyRecovery && sessionState === 'active' && modal !== 'restore' && (
        <ReadOnlyRecoveryPanel
          recovery={readOnlyRecovery}
          onRetry={switchAccessMode}
          onRestore={openRestore}
          onContinue={() => setReadOnlyRecovery(null)}
        />
      )}{' '}
      {lastLogonNotice && (
        <LastLogonNotice
          record={lastLogonNotice.record}
          systemName={lastLogonNotice.systemName}
          onClose={closeLastLogon}
        />
      )}{' '}
      {(sessionState === 'idle' || sessionState === 'logged-off' || sessionState === 'blocked') && (
        <SessionLock
          accessMode={accessMode}
          state={sessionState}
          message={sessionMessage}
          portableHost={Boolean(trackerWindow().__portableHost)}
          onReconnect={reconnect}
          onEndSession={endBlockedSession}
        />
      )}
    </main>
  );
}
