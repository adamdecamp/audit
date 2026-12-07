'use client';
import {
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  Suspense
} from 'react';
import { SystemRulesSummary } from './components/SystemRulesSummary.tsx';
import { ComplianceTrendChart } from './components/ComplianceTrendChart.tsx';
import { recordComplianceHistory } from './application/compliance-trend.ts';
import { InputError } from './lib/input-error.ts';
import {
  applyColorScheme,
  colorSchemeStorageKey,
  defaultColorSchemeId,
  parseColorSchemeChoice,
  resolveColorScheme,
  type ColorSchemeChoice
} from './lib/color-schemes.ts';

import { LiveProcessingStatus } from './components/LiveProcessingStatus.tsx';
import { useProcessingStatus } from './hooks/useProcessingStatus.ts';
import { useRecoveryCenter } from './hooks/useRecoveryCenter.ts';
import { AccessModeGate, OperatorIdentityGate, SessionLock } from './components/SessionPanels.tsx';
import { LastLogonNotice } from './components/LastLogonNotice.tsx';
import { useLastLogonNotice } from './hooks/useLastLogonNotice.ts';
import { LegacyWorkspaceRecoveryPanel } from './components/LegacyWorkspaceRecoveryPanel.tsx';
import { ReadOnlyRecoveryPanel } from './components/ReadOnlyRecoveryPanel.tsx';
import { DirectoryHeader } from './components/DirectoryHeader.tsx';

import { AccessibleModal } from './components/AccessibleModal.tsx';
import { ConfirmationCenter } from './components/ConfirmationCenter.tsx';
import { NotificationCenter, notify } from './components/NotificationCenter.tsx';
import type { SessionChangeSummary } from './components/SessionChangeIndicator.tsx';
import { OperatorDashboardHeader } from './components/OperatorDashboardHeader.tsx';
import { configureRecognitionAliasBridge } from './components/RenamerReview.tsx';
import type { RestoreCandidate, RestoreDrillResult } from './components/RecoveryPanel.tsx';
import {
  Archived,
  DirectoryPagination,
  Status,
  SyncScopeModal
} from './components/TrackerViewParts.tsx';
import { OutlookIntakePanel } from './components/OutlookIntakePanel.tsx';

import { createAuditAnchorReceipt } from './application/audit-anchor.ts';
import { publicationPhaseLabel, publicationPollDelay } from './application/publication-progress.ts';
import {
  formatAffiliatedOrganizations,
  normalizeAffiliatedOrganizations,
  userMatchesDirectoryQuery
} from './lib/affiliated-organization-utils.ts';
import { sha256Hex } from './application/backup-utils.ts';

import { mapWithConcurrency } from './lib/concurrency-utils.ts';
import { csvRows, filteredDirectoryCsvRows } from './application/csv-utils.ts';
import {
  insideArchiveTree,
  organizationFromFolderPath,
  validOrganizationFolderName
} from './application/document-renamer-utils.ts';
import { errorDetail, isMissingEvidenceError, oneLineText as oneLine } from './lib/error-utils.ts';
import { changeDescription } from './domain/change-description.ts';
import { installGlobalErrorReporting } from './lib/error-report-events.ts';
import { downloadJsonFile } from './lib/file-download.ts';
import { emptyLastLogonRecord } from './application/last-logon-utils.ts';
import {
  artifactKindFromFilename,
  canonicalArtifactKind,
  filenameIdentityMatches,
  identityKey
} from './lib/filename-utils.ts';

import {
  daysOverdueFor,
  daysUntilDueFor,
  directoryStatusFor,
  exceptionFor,
  requiredKinds,
  statusFor
} from './application/user-status-utils.ts';

import {
  individualNotificationBody,
  notificationWordingFor,
  outlookDraftSubject,
  notificationTemplateFor,
  type NotificationIssue,
  type NotificationState,
  type NotificationTemplate
} from './application/notification-utils.ts';
import {
  organizationStatusPackageRequiresPassphrase,
  organizationStatusTrustNote,
  parseOrganizationStatusPackage
} from './application/organization-status-package.ts';
import { withOperationTimeout } from './lib/operation-timeout.ts';
import {
  defaultDirectoryPageSize,
  directoryPageSize,
  paginateItems
} from './lib/pagination-utils.ts';
import {
  PortableStorageBusyError,
  SessionLeaseLostError,
  portableFetch,
  startPortablePresenceHeartbeat
} from './lib/portable-request-utils.ts';
import { normalizePrivilegedTypes, privilegedTypeMatches } from './lib/privileged-type-utils.ts';
import { type SyncMode } from './lib/sync-mode-utils.ts';
import { saarReadFromFields } from './application/saar-read-result.ts';
import { createSyncDigests } from './application/sync-file-digests.ts';
import {
  accessModeCanWrite,
  automaticSaveAllowed,
  idleActivityTime,
  idleClockBusy,
  idleTimeoutMs,
  laterTimestamp,
  sessionIdleExpired,
  type AccessMode
} from './lib/session-utils.ts';
import { isSyncCancellation, throwIfSyncCancelled } from './lib/sync-utils.ts';
import { officialEmailUpdate } from './lib/user-update-utils.ts';
import {
  dueSoonLabelFor,
  evidenceKindsFor,
  kindLabelFor,
  kindLabelsFor,
  registerSystemRequirementPolicies,
  roleLabelFor,
  requirementAppliesToUser,
  requirementPolicyFor
} from './domain/user-requirements.ts';
import { applicationVersion, complianceRuleSetVersion } from './lib/version.ts';
import {
  clearComplianceNotificationHistory,
  evidenceAssociationMatchesTransfer,
  isComplianceNotificationChange,
  reconcileEvidence,
  reconciliationIncludesEvidence,
  recordComplianceNotificationHistory,
  recordIndividualComplianceNotificationHistory,
  type ReconciliationIssue
} from './application/workflow-utils.ts';
import type {
  Artifact,
  ChangeRecord,
  RecognitionAlias,
  SystemRecord,
  UserRecord
} from './domain/tracker-models.ts';
import { decodeTrackerManifest, stripDemoData } from './application/manifest-service.ts';

import {
  calendarDateIn,
  calendarDateLabel,
  complianceTimeZoneFor,
  isValidTimeZone,
  registerSystemTimeZones
} from './lib/compliance-time-zone.ts';
import { SystemTimeZoneGate } from './components/TimeZonePrompt.tsx';
import { OrganizationContactsModal } from './components/OrganizationsModal.tsx';
import { OrganizationStatusModal } from './components/OrganizationStatusModal.tsx';
import { systemEditAuditEntries, systemEditIsUnchanged } from './application/system-edit.ts';
import {
  addedCustomTypes,
  signatureRequiredKindsUnder,
  customCodeInsideBuiltInName,
  customTypeConflict,
  decodeRequirementPolicy,
  kindLabelUnder,
  otherSystemCustomTypes,
  sameRequirementPolicy
} from './domain/requirement-policy.ts';
import { dashboardStats, issueItemsLabel } from './application/dashboard-stats.ts';
import { StorageHealthCard } from './components/StorageHealthCard.tsx';
import { ComplianceBadge } from './components/ComplianceBadge.tsx';
import { ShareWithOrganizationsModal } from './components/ShareWithOrganizationsModal.tsx';
import {
  complianceFilterAll,
  complianceLabels,
  matchesComplianceFilter
} from './application/user-compliance.ts';
import { SaveGenerations } from './application/sync-review-guard.ts';
import { SystemCommitPayloadCache } from './application/system-commit-service.ts';
import { verificationSessionNotice } from './application/storage-verification.ts';
import { validateOperatorFullName } from './lib/operator-identity.ts';
import type {
  AuditView,
  CachedMapping,
  EvidenceHandle,
  PendingSync,
  PortableRoot,
  ScanRejection,
  StorageHealth,
  StorageRoot
} from './application/tracker-workflow-types.ts';

import { formatDeleteUserCompletionAudit } from './application/user-deletion-service.ts';
import { readOnlyRecoveryFor, type ReadOnlyRecovery } from './application/read-only-recovery.ts';
import { isOfflineSnapshotSystem, offlineSnapshotRecords } from './application/offline-snapshot.ts';
import { userInformationEditNotice } from './application/user-information-edit.ts';
import {
  possibleDuplicateUserIssues,
  userInformationEditConflicts
} from './application/user-match-service.ts';

import { editedUserEvidenceReconciliation } from './application/sync-user-match-application.ts';

import { operatorProvenance } from './application/extraction-provenance.ts';
import { advanceSyncJob, syncStageForProgress } from './application/sync-job-state.ts';
import {
  clearLastResult,
  lastResultsNotice,
  readLastResults,
  recordsFingerprint,
  restoredSyncReview,
  saveLastResult,
  savedReconciliation,
  savedSyncReview,
  type LastResultKind
} from './application/last-results.ts';
import { LastResultsPanel, type LastResultsState } from './components/LastResultsPanel.tsx';

import { individualEmailCc } from './domain/organization-contacts.ts';
import { withoutReworkMarker } from './lib/rework-marker.ts';
import {
  isRecordedEvidence,
  recordedEvidenceKeys,
  signatureRequiredFor
} from './lib/evidence-signature.ts';

import {
  newPendingEvidenceMove,
  updatePendingEvidenceQueue,
  withPendingMoves,
  type PendingEvidenceMove
} from './domain/pending-evidence-moves.ts';
import { runPendingEvidenceMoves } from './application/pending-evidence-commit.ts';

import { decodeJsonResponse } from './infrastructure/runtime-decoders.ts';

import {
  downgradeLauncherSession,
  launcherHeaders,
  launcherPost,
  openLauncherSession,
  startLauncherProtectedOperation,
  upgradeLauncherSession
} from './infrastructure/launcher-session-client.ts';
import {
  isLegacyWorkspaceRecoveryRequired,
  readLegacyWorkspaceRecovery
} from './infrastructure/legacy-workspace-recovery.ts';
import {
  decodeCachedMappingResponse,
  decodeOperationReceipt,
  decodeOperatorDirectoryResponse,
  decodePublishResponse,
  decodeSelectedFolderResponse,
  decodeWorkspacePublicationProgress,
  decodeWorkspaceStatusResponse,
  type LastLogonRecord,
  type LegacyWorkspaceRecoveryResult,
  type LegacyWorkspaceRecoveryStatus,
  type OperatorDirectoryEntry,
  type PublishResponse,
  type StorageVerificationResponse as StorageVerificationResult
} from './infrastructure/portable-contracts.ts';
import {
  acquireLease,
  activePortableStorageRequests,
  appendAudit,
  appendAudits,
  backgroundSaveDebounceMs,
  browserOperationalDirectory,
  browserSupportDirectory,
  currentActor,
  isPortableRoot,
  leaseHolderMessage,
  leaseRenewMs,
  manifestChecksumFilename,
  manifestFilename,
  portableNetworkWriteTimeoutMs,
  portableRequest,
  renewOrReacquireLease,
  reportOperationalError,
  requireActiveLease,
  rootFor,
  shutdownPublicationTimeoutMs,
  systemRoots,
  trackerWindow,
  verifyBrowserAudit,
  waitForPortableStorageIdle
} from './services/storage-session.ts';
import {
  flushPendingErrorReports,
  listRestoreCandidates,
  persistSyncJob,
  readLastLogon,
  readManifest,
  readManifestAfterStorageSettles,
  readManifestReadOnly,
  readSyncJob,
  readVerifiedBackup,
  releaseLease,
  safeFilePart,
  scanPathKey,
  shutdownLeaseReleaseTimeoutMs,
  trackedBackupWrite,
  verifyMappedStorageHealth,
  warnAuditFailure,
  withStorageMutationTimeout,
  writeTextFile,
  writeVersionedBackup
} from './services/system-storage.ts';
import {
  archiveArtifactsBatch,
  archiveAllUserEvidence,
  archiveEvidence,
  artifactEvidenceReference,
  hashEvidenceContainer,
  hashEvidencePdf,
  organizationFolderNames,
  readSaar,
  refreshEvidenceLocations,
  relabelUserArtifacts,
  restoreDisabledSaarForReactivation,
  storeComplianceReport
} from './services/evidence-storage.ts';
import { outlookRequest, showOperationalError, uid, validEmail } from './services/page-helpers.ts';
import { type ReportPreset, organizationServices } from './services/report-presets.ts';
import { activeSyncJobs, createSyncSession } from './services/sync-session.ts';
const SyncReview = lazy(() =>
    import('./components/SyncReview.tsx').then(module => ({ default: module.SyncReview }))
  ),
  DocumentRenamerModal = lazy(() =>
    import('./components/DocumentRenamerModal.tsx').then(module => ({
      default: module.DocumentRenamerModal
    }))
  ),
  SystemsModal = lazy(() =>
    import('./components/SystemsModal.tsx').then(module => ({ default: module.SystemsModal }))
  ),
  EvidenceUnarchiveModal = lazy(() =>
    import('./components/EvidenceUnarchiveModal.tsx').then(module => ({
      default: module.EvidenceUnarchiveModal
    }))
  ),
  AddUser = lazy(() =>
    import('./components/AddUser.tsx').then(module => ({ default: module.AddUser }))
  ),
  UserModal = lazy(() =>
    import('./components/UserModal.tsx').then(module => ({ default: module.UserModal }))
  ),
  MessageAutomation = lazy(() =>
    import('./components/MessageAutomation.tsx').then(module => ({
      default: module.MessageAutomation
    }))
  ),
  ComplianceReportModal = lazy(() =>
    import('./components/ComplianceReportModal.tsx').then(module => ({
      default: module.ComplianceReportModal
    }))
  );
/** Loads the pop-up windows in the background once the page is idle, so the first open is instant without slowing startup. */
function preloadPopupWindows() {
  void import('./components/SyncReview.tsx');
  void import('./components/DocumentRenamerModal.tsx');
  void import('./components/SystemsModal.tsx');
  void import('./components/EvidenceUnarchiveModal.tsx');
  void import('./components/AddUser.tsx');
  void import('./components/UserModal.tsx');
  void import('./components/MessageAutomation.tsx');
  void import('./components/ComplianceReportModal.tsx');
}
const ColorSchemeModal = lazy(() =>
  import('./components/ColorSchemeModal.tsx').then(module => ({ default: module.ColorSchemeModal }))
);
const RestoreModal = lazy(() =>
    import('./components/RecoveryPanel.tsx').then(module => ({ default: module.RestoreModal }))
  ),
  AuditLogModal = lazy(() =>
    import('./components/OperationalPanels.tsx').then(module => ({ default: module.AuditLogModal }))
  ),
  OperatorDirectoryModal = lazy(() =>
    import('./components/OperationalPanels.tsx').then(module => ({
      default: module.OperatorDirectoryModal
    }))
  ),
  ReconciliationModal = lazy(() =>
    import('./components/OperationalPanels.tsx').then(module => ({
      default: module.ReconciliationModal
    }))
  ),
  RecoveryCenterLayer = lazy(() =>
    import('./components/OperationalPanels.tsx').then(module => ({
      default: module.RecoveryCenterLayer
    }))
  );
const directoryColumns = [
  ['SAAR', 'SAAR'],
  ['DoD Cyber', 'DoD Cyber Cert'],
  ['User Agreement', 'User Agreement'],
  ['8140 Memo', '8140 Cert Memo'],
  ['PRIV Training', 'Privileged User Training Cert'],
  ['DTA Training', 'DTA Training']
] as const;
const directoryPreferencesKey = 'audit-directory-preferences-v1';
const starterSystems: SystemRecord[] = [];
const starterUsers: UserRecord[] = [];
const lastResultsNoticed = new Set<string>();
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
    [query, setQuery] = useState(''),
    [accountFilter, setAccountFilter] = useState('Active users'),
    [roleFilter, setRoleFilter] = useState('All roles'),
    [privTypeFilterChoice, setPrivTypeFilter] = useState('All privileged user types'),
    [orgFilterChoice, setOrgFilter] = useState('All organizations'),
    [affiliationFilterChoice, setAffiliationFilter] = useState('All affiliated organizations'),
    [statusFilter, setStatusFilter] = useState('All statuses'),
    [complianceFilter, setComplianceFilter] = useState<string>(complianceFilterAll),
    [reportPreset, setReportPreset] = useState<ReportPreset>(),
    [statusOrganization, setStatusOrganization] = useState(''),
    [artifactFilterChoice, setArtifactFilter] = useState('All artifacts'),
    [directoryPageIndex, setDirectoryPageIndex] = useState(0),
    [directoryRowsPerPage, setDirectoryRowsPerPage] = useState(defaultDirectoryPageSize),
    [visibleColumnKinds, setVisibleColumnKinds] = useState<string[]>(
      directoryColumns.map(([, kind]) => kind)
    );
  const [emailFilter, setEmailFilter] = useState('All email statuses'),
    [saarFilter, setSaarFilter] = useState('All SAAR statuses');
  const [modal, setModal] = useState<
      | 'systems'
      | 'organizations'
      | 'contacts'
      | 'share'
      | 'organization-status'
      | 'archived'
      | 'add'
      | 'report'
      | 'messages'
      | 'user'
      | 'evidence'
      | 'renamer'
      | 'unarchive'
      | 'reconciliation'
      | 'sync-scope'
      | 'sync-review'
      | 'last-results'
      | 'restore'
      | 'audit'
      | 'operators'
      | 'colors'
      | null
    >(null),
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
    [dark, setDark] = useState(false),
    [colorScheme, setColorScheme] = useState<ColorSchemeChoice>({ id: defaultColorSchemeId }),
    [folderNames, setFolderNames] = useState<Record<string, string>>({}),
    [syncText, setSyncText] = useState('Sync'),
    [hydrated, setHydrated] = useState(false);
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
  const [reconciliationReportGenerating, setReconciliationReportGenerating] = useState(false),
    [reconciliationReportStatus, setReconciliationReportStatus] = useState(''),
    [reconciliationSavedAt, setReconciliationSavedAt] = useState(''),
    [lastResults, setLastResults] = useState<LastResultsState | null>(null);
  const [legacyRecovery, setLegacyRecovery] = useState<{
    storageId: string;
    logicalSystemId: string;
    status: LegacyWorkspaceRecoveryStatus;
  } | null>(null);
  const [readOnlyRecovery, setReadOnlyRecovery] = useState<ReadOnlyRecovery | null>(null);
  const sessionId = useRef(uid()).current,
    lastActivity = useRef(Date.now()),
    processingRunning = useRef(false),
    shutdownStarted = useRef(false),
    mappingRestoreStarted = useRef(false),
    directoryPreferencesLoaded = useRef(false),
    syncAbort = useRef<AbortController | null>(null),
    syncInProgress = useRef(false),
    leaseRenewPending = useRef(false),
    idleDisconnectPending = useRef(false),
    syncCheckpointWriteKey = useRef(''),
    pendingSyncBySystem = useRef(new Map<string, PendingSync>()),
    committedStateHashes = useRef(new Map<string, string>()),
    systemPayloadCache = useRef(new SystemCommitPayloadCache()).current,
    saveGenerations = useRef(new SaveGenerations()).current,
    publicationBySystem = useRef(
      new Map<string, { stateHash: string; promise: Promise<PublishResponse> }>()
    );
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
      try {
        localStorage.removeItem('isut-data-v2');
        setDark(localStorage.getItem('isut-theme') === 'dark');
        setColorScheme(parseColorSchemeChoice(localStorage.getItem(colorSchemeStorageKey)));
        const raw = localStorage.getItem(directoryPreferencesKey);
        if (raw) {
          const value = JSON.parse(raw) as Record<string, unknown>,
            text = (key: string, fallback: string) =>
              typeof value[key] === 'string' && String(value[key]).length <= 400
                ? String(value[key])
                : fallback;
          setAccountFilter(text('accountFilter', 'Active users'));
          setEmailFilter(text('emailFilter', 'All email statuses'));
          setSaarFilter(text('saarFilter', 'All SAAR statuses'));
          setOrgFilter(text('orgFilter', 'All organizations'));
          setAffiliationFilter(text('affiliationFilter', 'All affiliated organizations'));
          setRoleFilter(text('roleFilter', 'All roles'));
          setPrivTypeFilter(text('privTypeFilter', 'All privileged user types'));
          setStatusFilter(text('statusFilter', 'All statuses'));
          setArtifactFilter(text('artifactFilter', 'All artifacts'));
          setDirectoryRowsPerPage(directoryPageSize(Number(value.rowsPerPage)));
          const allowed = new Set<string>(directoryColumns.map(([, kind]) => kind)),
            columns = Array.isArray(value.visibleColumnKinds)
              ? value.visibleColumnKinds.filter(
                  (item): item is string => typeof item === 'string' && allowed.has(item)
                )
              : [];
          if (columns.length) setVisibleColumnKinds(Array.from(new Set(columns)));
        }
      } catch {}
      directoryPreferencesLoaded.current = true;
      setHydrated(true);
    });
  }, []);
  useEffect(() => {
    if (!hydrated || !directoryPreferencesLoaded.current) return;
    try {
      localStorage.setItem(
        directoryPreferencesKey,
        JSON.stringify({
          accountFilter,
          emailFilter,
          saarFilter,
          orgFilter: orgFilterChoice,
          affiliationFilter: affiliationFilterChoice,
          roleFilter,
          privTypeFilter: privTypeFilterChoice,
          statusFilter,
          artifactFilter: artifactFilterChoice,
          rowsPerPage: directoryRowsPerPage,
          visibleColumnKinds
        })
      );
    } catch {}
  }, [
    hydrated,
    accountFilter,
    emailFilter,
    saarFilter,
    orgFilterChoice,
    affiliationFilterChoice,
    roleFilter,
    privTypeFilterChoice,
    statusFilter,
    artifactFilterChoice,
    directoryRowsPerPage,
    visibleColumnKinds
  ]);
  useEffect(() => {
    if (!hydrated || !trackerWindow().__portableHost) return;
    return startPortablePresenceHeartbeat(() => launcherPost('/api/presence', true));
  }, [hydrated]);
  useEffect(() => {
    const systemId = trackerWindow().__activeSystemId;
    if (!systemId || !processing) return;
    const root = rootFor(systemId),
      job = activeSyncJobs.get(systemId);
    if (!root || !job) return;
    const stage = syncStageForProgress(job.stage, processing, !!pendingSync);
    const next = advanceSyncJob(
        job,
        stage,
        processing.detail ?? processing.phase,
        processing.processed ?? 0,
        processing.total ?? 0
      ),
      key = `${systemId}:${next.stage}:${next.processed}:${next.total}:${next.message}`;
    if (key === syncCheckpointWriteKey.current) return;
    syncCheckpointWriteKey.current = key;
    activeSyncJobs.set(systemId, next);
    const timer = window.setTimeout(
      () => void persistSyncJob(root, next).catch(() => undefined),
      250
    );
    return () => window.clearTimeout(timer);
  }, [processing, pendingSync]);
  useEffect(() => {
    const systemId = selected,
      root = rootFor(systemId);
    if (!hydrated || !systemId || !root || sessionState !== 'active') return;
    void readSyncJob(root)
      .then(job => {
        if (!job || !job.recoverable || activeSyncJobs.has(systemId)) return;
        activeSyncJobs.set(systemId, job);
        setSessionMessage(
          current =>
            current ||
            `Prior Sync stopped during ${job.stage}. Run Sync to resume from protected journals.`
        );
      })
      .catch(() => undefined);
  }, [hydrated, selected, sessionState]);
  // Reopens the saved Sync review only while the records still match the ones it was built from.
  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    if (hydrated && sessionState === 'active' && accessModeCanWrite(accessMode))
      void loadLastResults(selected, true).catch(() => undefined);
  }, [hydrated, selected, sessionState, accessMode]);
  /* eslint-enable react-hooks/exhaustive-deps */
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
  const rememberSyncReview = (
    systemId: string,
    review: PendingSync | null,
    baseSystems: SystemRecord[] = [],
    baseUsers: UserRecord[] = []
  ) => {
    const request = outlookRequest(systemId);
    if (request)
      void (async () => {
        if (!review) {
          await clearLastResult(request, 'sync');
          return;
        }
        const saved = savedSyncReview(
          review,
          await recordsFingerprint(baseSystems, baseUsers, recognitionAliases, systemId, sha256Hex),
          currentActor()
        );
        await saveLastResult(request, saved);
        setLastResults(current => current && { ...current, sync: saved, syncCurrent: true });
      })().catch(() => undefined);
  };
  async function discardLastResult(kind: LastResultKind) {
    const request = outlookRequest(effectiveSelected);
    if (request) await clearLastResult(request, kind).catch(() => undefined);
    setLastResults(current => current && { ...current, [kind]: null });
  }
  // The state values in this dependency list intentionally refresh the lease timer's backup snapshot.
  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    trackerWindow().__trackerSessionId = sessionId;
    trackerWindow().__trackerAccessMode = accessMode;
    const activity = () => {
      if (sessionState === 'active') lastActivity.current = Date.now();
    };
    document.addEventListener('pointerdown', activity);
    document.addEventListener('keydown', activity);
    document.addEventListener('wheel', activity, { passive: true });
    const protectedOperationActive = (systemId: string) =>
      syncInProgress.current || publicationBySystem.current.has(systemId);
    const timer = setInterval(() => {
      const systemId = trackerWindow().__activeSystemId;
      if (!systemId || sessionState !== 'active') return;
      const root = rootFor(systemId),
        protectedWork = protectedOperationActive(systemId),
        idleBusy = idleClockBusy(
          protectedWork,
          processingRunning.current,
          activePortableStorageRequests.size
        );
      lastActivity.current = idleActivityTime(lastActivity.current, idleBusy, Date.now());
      if (sessionIdleExpired(Date.now(), lastActivity.current, idleBusy, idleTimeoutMs)) {
        if (!idleDisconnectPending.current) void disconnectForInactivity(systemId, root);
        return;
      }
      if (!root || accessMode !== 'full' || leaseRenewPending.current || protectedWork) return;
      leaseRenewPending.current = true;
      void renewOrReacquireLease(root, sessionId)
        .then(result => {
          if (!result.acquired) {
            if (protectedOperationActive(systemId)) return;
            syncAbort.current?.abort();
            const holder = leaseHolderMessage(result);
            setSessionMessage(`${holder} Reconnect to continue.`);
            setSessionState('blocked');
            void reportOperationalError(
              'Session lease renewal failed.',
              new SessionLeaseLostError(holder),
              systemId,
              { audit: false }
            );
          }
        })
        .catch(async error => {
          if (protectedOperationActive(systemId)) return;
          syncAbort.current?.abort();
          const reported = await reportOperationalError(
            'Session lease renewal failed.',
            error,
            systemId,
            { audit: false }
          );
          setSessionMessage(reported.message);
          setSessionState('blocked');
        })
        .finally(() => {
          leaseRenewPending.current = false;
        });
    }, leaseRenewMs);
    return () => {
      document.removeEventListener('pointerdown', activity);
      document.removeEventListener('keydown', activity);
      document.removeEventListener('wheel', activity);
      clearInterval(timer);
    };
  }, [accessMode, sessionId, sessionState, systems, users]);
  /* eslint-enable react-hooks/exhaustive-deps */
  // Processing time never counts as idle time: the idle clock restarts when a long process finishes.
  useEffect(() => {
    const running = processing?.state === 'running';
    if (processingRunning.current && !running) lastActivity.current = Date.now();
    processingRunning.current = running;
  }, [processing]);
  // This effect intentionally runs once after hydration. It restores mappings and records only;
  // Sync remains an explicit operator action. Full Access is activated only after database,
  // backup, and audit integrity pass the startup health check.
  useEffect(() => {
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
          nextAliases.push(
            ...clean.recognitionAliases.filter(alias => alias.systemId === stored.id)
          );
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
          if (verification.manifest)
            await applyVerifiedSystemManifest(target, verification.manifest);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accessMode, hydrated, sessionId]);
  // Persist only the actively leased system.
  useEffect(() => {
    if (!automaticSaveAllowed(hydrated, sessionState, syncRunning, accessMode)) return;
    const systemId = selected || trackerWindow().__activeSystemId,
      root = rootFor(systemId);
    if (!systemId || !root) return;
    let cancelled = false,
      timer: number | undefined;
    const save = async (attempt = 0) => {
      try {
        await writeSystemManifest(root, systemId, systems, users);
        if (!cancelled)
          setSessionMessage(current =>
            current.startsWith('A background save was deferred') ? '' : current
          );
      } catch (error) {
        if (cancelled) return;
        if (error instanceof PortableStorageBusyError) {
          setSessionMessage(
            'A background save was deferred while another verified storage operation was finishing. Your exclusive session remains active.'
          );
          updateHealth(systemId, {
            status: 'checking',
            message: 'Background save deferred until the active storage operation completes.'
          });
          if (attempt < 12) {
            timer = window.setTimeout(() => void save(attempt + 1), 5000);
            return;
          }
          await reportOperationalError(
            'Automatic shared-system save remained deferred for one minute.',
            error,
            systemId
          );
          updateHealth(systemId, {
            status: 'error',
            message:
              'Background save remains pending; the session is still active and the next record change or shutdown will retry it.'
          });
          return;
        }
        const reported = await reportOperationalError(
          'Automatic shared-system save failed.',
          error,
          systemId
        );
        setSessionMessage(reported.message);
        setSessionState('blocked');
      }
    };
    // Coalesce rapid edits; explicit operations still save immediately.
    void launcherPost('/api/backup-dirty', true);
    timer = window.setTimeout(() => void save(), backgroundSaveDebounceMs);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
    // writeSystemManifest is component-scoped; the explicit state inputs below define when a background save is required.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    accessMode,
    hydrated,
    systems,
    users,
    recognitionAliases,
    sessionState,
    selected,
    syncRunning
  ]);
  useEffect(() => {
    if (hydrated)
      try {
        localStorage.setItem('isut-theme', dark ? 'dark' : 'light');
      } catch {}
  }, [dark, hydrated]);
  // The color scheme recolors the brand colors in globals.css; it is a display preference kept like Dark Mode.
  // The saved scheme is applied before the first paint, so the original colors never flash; after that the choice drives it.
  useLayoutEffect(() => {
    try {
      applyColorScheme(
        resolveColorScheme(parseColorSchemeChoice(localStorage.getItem(colorSchemeStorageKey))),
        document.documentElement
      );
    } catch {}
  }, []);
  useLayoutEffect(() => {
    try {
      if (localStorage.getItem('isut-theme') === 'dark')
        document.querySelector('main.app')?.classList.add('dark');
    } catch {}
  }, []);
  useEffect(() => {
    if (!hydrated) return;
    applyColorScheme(resolveColorScheme(colorScheme), document.documentElement);
    try {
      localStorage.setItem(colorSchemeStorageKey, JSON.stringify(colorScheme));
    } catch {}
  }, [colorScheme, hydrated]);
  // Register each system's time zone and evidence requirements before any status is computed from these systems.
  const systemsById = useMemo(() => {
      registerSystemTimeZones(systems);
      registerSystemRequirementPolicies(systems);
      return new Map(systems.map(item => [item.id, item]));
    }, [systems]),
    effectiveSelected = systems.some(s => s.id === selected && !s.archived)
      ? selected
      : (systems.find(s => !s.archived)?.id ?? selected),
    system = systemsById.get(effectiveSelected),
    systemUsers = useMemo(
      () => users.filter(u => u.systemId === effectiveSelected),
      [users, effectiveSelected]
    ),
    orgs = useMemo(
      () => Array.from(new Set(systemUsers.map(u => u.organization))).sort(),
      [systemUsers]
    ),
    affiliatedOrganizations = useMemo(
      () =>
        normalizeAffiliatedOrganizations(systemUsers.flatMap(u => u.affiliatedOrganizations)).sort(
          (a, b) => a.localeCompare(b)
        ),
      [systemUsers]
    ),
    privilegedTypes = useMemo(
      () => normalizePrivilegedTypes(systemUsers.flatMap(u => u.privilegedTypes)).sort(),
      [systemUsers]
    );
  // Evidence already recorded for a user stays accepted; Sync applies a system's digital-signature setting only to new evidence.
  const recordedEvidence = useMemo(() => recordedEvidenceKeys(users), [users]);
  // What each file's content check learned during the current Sync, so its analysis does not read the same file from the share again.
  const syncDigests = useRef(createSyncDigests());
  /** A SAAR's fields from this Sync's content check when they are known; otherwise the file is read as before. */
  const readSaarOnce = async (
    evidence: { ref: EvidenceHandle; path: string; size?: number; lastModifiedUnixMs?: number },
    signal: AbortSignal,
    recover: boolean
  ) => {
    const digest = syncDigests.current.find(evidence),
      known =
        digest?.saarFields && !digest.encryptedPdf
          ? saarReadFromFields(digest.saarFields, digest.pdfName, recover)
          : undefined;
    return known ?? readSaar(evidence.ref, signal, recover);
  };
  /** A PDF's content hash from this Sync's content check when it is known; otherwise the file is read and hashed. */
  const hashPdfOnce = async (
    item: {
      ref: EvidenceHandle;
      path: string;
      filename: string;
      size?: number;
      lastModifiedUnixMs?: number;
    },
    signal: AbortSignal
  ) =>
    syncDigests.current.find(item)?.pdfSha256 ?? hashEvidencePdf(item.ref, item.filename, signal);
  // Filters are remembered across systems; one the selected system does not offer (another system's organization or
  // evidence type) counts as "All" here, so the Directory never empties under a filter its lists cannot show.
  const orgFilter =
      orgFilterChoice === 'All organizations' || orgs.includes(orgFilterChoice)
        ? orgFilterChoice
        : 'All organizations',
    affiliationFilter =
      affiliationFilterChoice === 'All affiliated organizations' ||
      affiliatedOrganizations.some(
        value =>
          value.localeCompare(affiliationFilterChoice, undefined, { sensitivity: 'accent' }) === 0
      )
        ? affiliationFilterChoice
        : 'All affiliated organizations',
    privTypeFilter =
      privTypeFilterChoice === 'All privileged user types' ||
      privilegedTypes.some(type => privilegedTypeMatches(type, privTypeFilterChoice))
        ? privTypeFilterChoice
        : 'All privileged user types',
    artifactFilter =
      artifactFilterChoice === 'All artifacts' ||
      evidenceKindsFor(effectiveSelected).includes(artifactFilterChoice)
        ? artifactFilterChoice
        : 'All artifacts';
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
  function updateHealth(systemId: string, update: Partial<StorageHealth>) {
    setStorageHealth(current => ({
      ...current,
      [systemId]: { ...(current[systemId] ?? { status: 'unmapped' }), ...update }
    }));
  }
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
    if (!normalized || normalized.systems.length !== 1 || normalized.systems[0].id !== systemId)
      throw new Error(
        'The verified shared database is invalid or belongs to another information system.'
      );
    const clean = stripDemoData(normalized),
      stored = clean.systems[0],
      systemUsers = clean.users.filter(user => user.systemId === systemId),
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
  useEffect(() => {
    // Read-Only Access has no local changes to report, and the launcher refuses workspace-status without Full Access.
    const root = rootFor(effectiveSelected);
    if (
      !hydrated ||
      !effectiveSelected ||
      !root ||
      sessionState !== 'active' ||
      !accessModeCanWrite(accessMode)
    ) {
      queueMicrotask(() => setSessionChangeSummary({ state: 'unavailable' }));
      return;
    }
    const controller = new AbortController(),
      timer = window.setTimeout(
        () =>
          void (async () => {
            try {
              setSessionChangeSummary({ state: 'checking' });
              const { stateHash } = await systemCommitState(systems, users, effectiveSelected);
              if (isPortableRoot(root)) {
                const response = await portableRequest(root, 'workspace-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ stateHash }),
                    signal: controller.signal
                  }),
                  status = await decodeJsonResponse(
                    response,
                    'Workspace status',
                    decodeWorkspaceStatusResponse,
                    64 * 1024
                  );
                // The launcher stores its own state hash format, which never equals this page's, so the database is judged by whether this page's state is saved locally and whether the launcher has local saves not yet published.
                const databaseChangePending =
                    status.dirty === undefined || status.metadataCurrent === undefined
                      ? status.databaseChangePending
                      : committedStateHashes.current.get(effectiveSelected) !== stateHash ||
                        status.dirty ||
                        !status.metadataCurrent,
                  clean = !databaseChangePending && !status.evidenceWorkPending;
                setSessionChangeSummary({
                  state: clean ? 'clean' : status.interruptedRecovery ? 'attention' : 'pending',
                  databaseChangePending,
                  pendingEvidenceCount: status.pendingEvidenceCount,
                  interruptedRecovery: status.interruptedRecovery,
                  lastCommittedAt: status.saved,
                  message: status.interruptedRecovery
                    ? 'An interrupted publication or file transaction is preserved for recovery.'
                    : undefined
                });
                return;
              }
              const clean = committedStateHashes.current.get(effectiveSelected) === stateHash;
              setSessionChangeSummary({
                state: clean ? 'clean' : 'pending',
                databaseChangePending: !clean,
                pendingEvidenceCount: 0,
                lastCommittedAt: storageHealth[effectiveSelected]?.lastSaved
              });
            } catch (error) {
              if (!controller.signal.aborted)
                setSessionChangeSummary({
                  state: 'unavailable',
                  message: errorDetail(error, 'Local commit status could not be read.')
                });
            }
          })(),
        450
      );
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [
    hydrated,
    effectiveSelected,
    systems,
    users,
    recognitionAliases,
    sessionState,
    accessMode,
    storageHealth,
    systemCommitState
  ]);
  useEffect(() => {
    trackerWindow().__activeSystemId = effectiveSelected;
  }, [effectiveSelected]);
  const visible = useMemo(() => {
    const asOf = new Date();
    return users
      .filter(u => u.systemId === effectiveSelected && !systemsById.get(u.systemId)?.archived)
      .filter(
        u =>
          accountFilter === 'All users' ||
          (accountFilter === 'Disabled users' ? u.disabled : !u.disabled)
      )
      .filter(
        u =>
          emailFilter === 'All email statuses' ||
          (emailFilter === 'Official Email missing'
            ? !validEmail(u.email.trim())
            : validEmail(u.email.trim()))
      )
      .filter(
        u =>
          saarFilter === 'All SAAR statuses' ||
          (saarFilter === 'SAAR missing'
            ? statusFor(u, 'SAAR', asOf) === 'Missing'
            : statusFor(u, 'SAAR', asOf) !== 'Missing')
      )
      .filter(u => orgFilter === 'All organizations' || u.organization === orgFilter)
      .filter(
        u =>
          affiliationFilter === 'All affiliated organizations' ||
          u.affiliatedOrganizations.some(
            value =>
              value.localeCompare(affiliationFilter, undefined, { sensitivity: 'accent' }) === 0
          )
      )
      .filter(u => roleFilter === 'All roles' || u.roles.includes(roleFilter))
      .filter(
        u =>
          privTypeFilter === 'All privileged user types' ||
          u.privilegedTypes.some(type => privilegedTypeMatches(type, privTypeFilter))
      )
      .filter(u => matchesComplianceFilter(u, complianceFilter, asOf))
      .filter(u => userMatchesDirectoryQuery(u, query))
      .filter(u => {
        const required = requiredKinds(u),
          kinds =
            artifactFilter === 'All artifacts'
              ? required
              : required.includes(artifactFilter)
                ? [artifactFilter]
                : [];
        return (
          kinds.length > 0 &&
          (statusFilter === 'All statuses' ||
            kinds.some(k => directoryStatusFor(u, k, asOf) === statusFilter))
        );
      });
  }, [
    users,
    systemsById,
    effectiveSelected,
    accountFilter,
    emailFilter,
    saarFilter,
    orgFilter,
    affiliationFilter,
    roleFilter,
    privTypeFilter,
    query,
    statusFilter,
    artifactFilter,
    complianceFilter
  ]);
  // A system's custom evidence types get their own columns. They show unless hidden here, so they never load hidden from saved preferences.
  const customColumns = useMemo(
      () =>
        (systemsById.get(effectiveSelected)?.requirementPolicy?.customTypes ?? []).map(
          type => [type.name, type.name] as const
        ),
      [effectiveSelected, systemsById]
    ),
    [hiddenCustomColumns, setHiddenCustomColumns] = useState<string[]>([]);
  const systemColumns = useMemo(() => {
      const policy = systemsById.get(effectiveSelected)?.requirementPolicy;
      return [
        ...directoryColumns.map(
          ([label, kind]) =>
            [
              policy && kindLabelUnder(policy, kind) !== kind
                ? kindLabelUnder(policy, kind)
                : label,
              kind
            ] as const
        ),
        ...customColumns
      ];
    }, [customColumns, effectiveSelected, systemsById]),
    shownColumnKinds = useMemo(
      () => [
        ...visibleColumnKinds,
        ...customColumns.map(([, kind]) => kind).filter(kind => !hiddenCustomColumns.includes(kind))
      ],
      [visibleColumnKinds, customColumns, hiddenCustomColumns]
    );
  const chooseColumns = (kinds: string[]) => {
    const custom = customColumns.map(([, kind]) => kind);
    setVisibleColumnKinds(kinds.filter(kind => !custom.includes(kind)));
    setHiddenCustomColumns(custom.filter(kind => !kinds.includes(kind)));
  };
  const shownColumns = useMemo(() => {
    const selectedColumns = systemColumns.filter(([, kind]) => shownColumnKinds.includes(kind));
    return visible.length
      ? selectedColumns.filter(([, kind]) => visible.some(u => requirementAppliesToUser(u, kind)))
      : selectedColumns;
  }, [visible, systemColumns, shownColumnKinds]);
  const directoryPage = useMemo(
    () => paginateItems(visible, directoryPageIndex, directoryPageSize(directoryRowsPerPage)),
    [visible, directoryPageIndex, directoryRowsPerPage]
  );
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
  async function writeSystemManifest(
    h: StorageRoot,
    systemId: string,
    nextSystems = systems,
    nextUsers = users,
    signal?: AbortSignal,
    nextAliases = recognitionAliases
  ) {
    updateHealth(systemId, {
      status: 'saving',
      message: isPortableRoot(h)
        ? 'Saving changes to the local working database…'
        : 'Saving database, integrity checksum, and backup…'
    });
    try {
      const result = await trackedBackupWrite(
        async operationSignal => {
          throwIfSyncCancelled(operationSignal);
          await requireActiveLease(h);
          const { stateHash, database, csv } = await systemCommitPayload(
              nextSystems,
              nextUsers,
              systemId,
              nextAliases
            ),
            knownHash = committedStateHashes.current.get(systemId),
            previousSaved = storageHealth[systemId]?.lastSaved ?? new Date().toISOString(),
            previousBackup = storageHealth[systemId]?.lastBackup ?? previousSaved;
          if (knownHash === stateHash)
            return { saved: previousSaved, backup: previousBackup, unchanged: true };
          if (isPortableRoot(h)) {
            const commitResponse = await portableRequest(h, 'state-commit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ database, csv }),
                signal: operationSignal
              }),
              saved = (await commitResponse.json()) as {
                saved: string;
                backup?: string;
                unchanged?: boolean;
              },
              unchanged = !!saved.unchanged;
            committedStateHashes.current.set(systemId, stateHash);
            return {
              saved: unchanged ? previousSaved : saved.saved,
              backup: unchanged ? previousBackup : (saved.backup ?? saved.saved),
              unchanged
            };
          }
          throwIfSyncCancelled(operationSignal);
          const operational = await browserOperationalDirectory(h),
            manifestText = JSON.stringify(database, null, 2),
            f = await operational.getFileHandle(manifestFilename, { create: true }),
            w = await f.createWritable();
          try {
            await w.write(manifestText);
            throwIfSyncCancelled(operationSignal);
            await w.close();
          } catch (error) {
            await w.abort().catch(() => undefined);
            throw error;
          }
          const manifestSha256 = await sha256Hex(manifestText);
          await writeTextFile(
            operational,
            manifestChecksumFilename,
            `${manifestSha256}  ${manifestFilename}\n`
          );
          const backup = await browserSupportDirectory(h, 'backup'),
            today = new Date().toISOString().slice(0, 10),
            bf = await backup.getFileHandle(`user-tracker-${today}.csv`, { create: true }),
            bw = await bf.createWritable();
          try {
            await bw.write(csv);
            throwIfSyncCancelled(operationSignal);
            await bw.close();
          } catch (error) {
            await bw.abort().catch(() => undefined);
            throw error;
          }
          await writeVersionedBackup(backup, database);
          committedStateHashes.current.set(systemId, stateHash);
          return { saved: database.updated, backup: database.updated, unchanged: false };
        },
        signal,
        isPortableRoot(h) ? portableNetworkWriteTimeoutMs : 120000
      );
      if (!result.unchanged) saveGenerations.advance(systemId);
      updateHealth(systemId, {
        status: 'healthy',
        lastSaved: result.saved,
        lastBackup: result.backup,
        message: isPortableRoot(h)
          ? result.unchanged
            ? 'No new changes to save. Changes already saved locally are published by Commit Session or Log Off.'
            : 'Changes are saved locally; the shared master will update when the session is committed or logged off.'
          : result.unchanged
            ? 'Database is unchanged; the verified shared copy and backup remain current.'
            : 'Database, integrity checksum, and backup are current.'
      });
      return result;
    } catch (error) {
      updateHealth(systemId, {
        status: 'error',
        message:
          error instanceof Error ? error.message : 'Database, checksum, or backup write failed.'
      });
      throw error;
    }
  }
  async function saveRecognitionAliases(
    nextAliases: RecognitionAlias[],
    action: string,
    nextUsers = users
  ) {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) throw new Error('Map the selected information system folder first.');
    setRecognitionAliases(nextAliases);
    if (nextUsers !== users) setUsers(nextUsers);
    await writeSystemManifest(root, systemId, systems, nextUsers, undefined, nextAliases);
    warnAuditFailure(await appendAudit(action, systemId));
  }
  configureRecognitionAliasBridge({
    aliases: recognitionAliases,
    users,
    operator: currentActor(),
    save: saveRecognitionAliases
  });
  async function monitorWorkspacePublication(
    h: PortableRoot,
    signal: AbortSignal,
    onPhase: (
      phase: string,
      detail?: string,
      processed?: number,
      total?: number,
      unit?: string
    ) => void
  ) {
    while (!signal.aborted) {
      try {
        const response = await portableRequest(h, 'workspace-progress', { signal }),
          progress = await decodeJsonResponse(
            response,
            'Workspace publication progress',
            decodeWorkspacePublicationProgress,
            64 * 1024
          );
        if (progress.active) {
          const detail = progress.filename
            ? `Latest file: ${progress.filename}`
            : progress.total
              ? `${progress.total} evidence file${progress.total === 1 ? '' : 's'} planned.`
              : 'Publishing database changes.';
          onPhase(
            publicationPhaseLabel(progress.phase),
            detail,
            progress.processed,
            progress.total,
            'files'
          );
        }
      } catch (error) {
        if (signal.aborted) return;
        console.debug('Session Commit progress update was temporarily unavailable.', error);
      }
      try {
        await publicationPollDelay(signal);
      } catch {
        return;
      }
    }
  }
  async function publishSystemWorkspace(
    h: StorageRoot,
    systemId: string,
    nextSystems = systems,
    nextUsers = users,
    signal?: AbortSignal,
    onPhase?: (
      phase: string,
      detail?: string,
      processed?: number,
      total?: number,
      unit?: string
    ) => void
  ): Promise<PublishResponse> {
    if (!isPortableRoot(h)) {
      onPhase?.('Publishing to Shared Drive', 'Saving the browser-mapped database and backup.');
      return writeSystemManifest(h, systemId, nextSystems, nextUsers, signal);
    }
    throwIfSyncCancelled(signal);
    onPhase?.('Checking Local Changes', 'Reading protected local commit metadata only.');
    const { stateHash } = await systemCommitState(nextSystems, nextUsers, systemId),
      inFlight = publicationBySystem.current.get(systemId);
    if (inFlight) {
      if (inFlight.stateHash === stateHash) return inFlight.promise;
      await inFlight.promise;
      return publishSystemWorkspace(h, systemId, nextSystems, nextUsers, signal, onPhase);
    }
    const promise = (async (): Promise<PublishResponse> => {
      throwIfSyncCancelled(signal);
      updateHealth(systemId, {
        status: 'saving',
        message: 'Checking protected local commit metadata…'
      });
      const statusResponse = await portableRequest(h, 'workspace-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ stateHash }),
          signal
        }),
        status = await decodeJsonResponse(
          statusResponse,
          'Workspace status',
          decodeWorkspaceStatusResponse,
          64 * 1024
        );
      throwIfSyncCancelled(signal);
      // Skipped only when these exact records were already saved locally, the launcher has no unpublished saves and current metadata, and no evidence work waits. (The launcher's own noChanges compares hashes in different formats, so it is used only by an older launcher.)
      const nothingToPublish =
        status.dirty === undefined || status.metadataCurrent === undefined
          ? status.noChanges
          : committedStateHashes.current.get(systemId) === stateHash &&
            !status.dirty &&
            status.metadataCurrent &&
            !status.evidenceWorkPending;
      if (nothingToPublish) {
        committedStateHashes.current.set(systemId, stateHash);
        updateHealth(systemId, {
          status: 'healthy',
          lastSaved: status.saved,
          lastBackup: status.backup || status.saved,
          message:
            'No pending database or evidence changes were found in the protected local workspace.'
        });
        return {
          saved: status.saved,
          backup: status.backup,
          unchanged: true,
          noChanges: true,
          evidenceFastPath: true,
          stateHash,
          publishedFiles: 0,
          completedFiles: 0,
          completionErrors: [],
          compressedForPublication: 0,
          deferredLocalPdfs: 0,
          reusedFiles: 0,
          archivedConflicts: 0
        };
      }
      onPhase?.(
        'Preparing Evidence',
        status.evidenceWorkPending
          ? `${status.pendingEvidenceCount} indexed evidence file${status.pendingEvidenceCount === 1 ? ' is' : 's are'} pending or recovery work is required.`
          : 'Only database records changed; evidence processing will be skipped.'
      );
      const { database, csv } = await systemCommitPayload(nextSystems, nextUsers, systemId);
      throwIfSyncCancelled(signal);
      onPhase?.(
        'Publishing to Shared Drive',
        status.evidenceWorkPending
          ? 'Transferring and verifying pending evidence before publishing the database.'
          : 'Publishing the changed database and backup without scanning evidence.'
      );
      updateHealth(systemId, {
        status: 'saving',
        message: status.evidenceWorkPending
          ? 'Publishing pending evidence and database changes to the shared drive…'
          : 'Publishing database changes to the shared drive…'
      });
      const progressController = new AbortController(),
        stopProgress = () => progressController.abort();
      signal?.addEventListener('abort', stopProgress, { once: true });
      const progressMonitor = onPhase
        ? monitorWorkspacePublication(h, progressController.signal, onPhase)
        : Promise.resolve();
      let response: Response;
      try {
        response = await portableRequest(h, 'workspace-publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ database, csv }),
          signal
        });
      } finally {
        progressController.abort();
        signal?.removeEventListener('abort', stopProgress);
        await progressMonitor;
      }
      throwIfSyncCancelled(signal);
      onPhase?.(
        'Verifying Shared Publication',
        'Validating the launcher publication receipt and committed database.'
      );
      const result = await decodeJsonResponse(
        response,
        'Workspace publication',
        decodePublishResponse,
        100 * 1024 * 1024
      );
      throwIfSyncCancelled(signal);
      if (result.manifest && !result.noChanges)
        await applyVerifiedSystemManifest(systemId, result.manifest);
      else committedStateHashes.current.set(systemId, stateHash);
      onPhase?.(
        'Finalizing Session Commit',
        'Updating local publication receipts and completion status.'
      );
      const deferredWarning = result.deferredLocalPdfs
          ? ` ${result.deferredLocalPdfs} unfinished local PDF${result.deferredLocalPdfs === 1 ? ' remains' : 's remain'} available for Sync review.`
          : '',
        compressionSummary = result.compressedForPublication
          ? ` ${result.compressedForPublication} associated PDF${result.compressedForPublication === 1 ? ' was' : 's were'} validated and zipped locally before upload.`
          : '';
      const completionWarning = result.completionErrors?.length
        ? ` ${result.completionErrors.length} local publication warning${result.completionErrors.length === 1 ? ' needs' : 's need'} review; recoverable work and verified shared publication still succeeded.`
        : '';
      const message = result.noChanges
        ? 'No pending changes were found. The database and evidence files were left untouched.'
        : result.evidenceFastPath
          ? 'Database changes were published without scanning, compressing, or verifying evidence files.'
          : `Session published to the shared drive. ${result.publishedFiles ?? 0} verified evidence file${result.publishedFiles === 1 ? '' : 's'} published; ${result.completedFiles ?? 0} local cop${result.completedFiles === 1 ? 'y was' : 'ies were'} moved to Complete.${compressionSummary}${result.reusedFiles ? ` ${result.reusedFiles} existing shared ZIP${result.reusedFiles === 1 ? ' was' : 's were'} reused.` : ''}${result.archivedConflicts ? ` ${result.archivedConflicts} routed or conflicting file cop${result.archivedConflicts === 1 ? 'y was' : 'ies were'} preserved with a review filename.` : ''}${completionWarning}${deferredWarning}`;
      updateHealth(systemId, {
        status: 'healthy',
        lastSaved: result.saved,
        lastBackup: result.backup ?? result.saved,
        message
      });
      return result;
    })();
    publicationBySystem.current.set(systemId, { stateHash, promise });
    try {
      return await promise;
    } finally {
      if (publicationBySystem.current.get(systemId)?.promise === promise)
        publicationBySystem.current.delete(systemId);
    }
  }
  // Runs the file moves record changes queued for this system, saves the result locally, and returns the records to publish.
  async function runQueuedEvidenceMoves(
    root: StorageRoot,
    systemId: string,
    progress?: (done: number, total: number, label: string) => void
  ) {
    const system = systems.find(item => item.id === systemId);
    if (!system?.pendingEvidenceMoves?.length) return { systems, users, warnings: [] as string[] };
    const result = await runPendingEvidenceMoves(system, users, {
      archiveMany: (owner, artifacts) => archiveArtifactsBatch(root, owner, artifacts),
      archive: async (owner, artifact) => {
        const located = await artifactEvidenceReference(root, owner as UserRecord, artifact);
        return withStorageMutationTimeout(`Archiving ${artifact.filename}`, signal =>
          archiveEvidence(
            root,
            {
              id: `commit:${owner.id}:${located.path}`,
              userId: owner.id,
              kind: artifact.kind,
              filename: artifact.filename,
              path: located.path,
              currentFilename: artifact.filename,
              ref: located.ref
            },
            signal
          )
        );
      },
      relabel: async user => {
        const relabeled = await relabelUserArtifacts(root, user, user),
          { issueDetails, reconciledRecord } = editedUserEvidenceReconciliation(
            user,
            user.artifacts,
            relabeled.moves,
            relabeled.issues,
            currentActor()
          );
        return { user: reconciledRecord, issues: relabeled.issues.length, detail: issueDetails };
      },
      restoreSaar: user => restoreDisabledSaarForReactivation(root, user),
      archiveDeletedUser: (user, systemUsers) =>
        archiveAllUserEvidence(root, user as unknown as UserRecord, systemUsers, target =>
          refreshEvidenceLocations(target)
        ),
      isArchived: insideArchiveTree,
      isMissing: isMissingEvidenceError,
      isFatal: error => error instanceof SessionLeaseLostError,
      describe: error => errorDetail(error, 'The file could not be moved.'),
      actor: currentActor(),
      onProgress: progress
    });
    const nextSystems = systems.map(item => (item.id === systemId ? result.system : item));
    await writeSystemManifest(root, systemId, nextSystems, result.users);
    setSystems(nextSystems);
    setUsers(result.users);
    for (const line of result.audit) warnAuditFailure(await appendAudit(line, systemId));
    return { systems: nextSystems, users: result.users, warnings: result.warnings };
  }
  async function publishForShutdown(root: StorageRoot, systemId: string) {
    const queued = await runQueuedEvidenceMoves(root, systemId),
      result = await withOperationTimeout(
        signal => publishSystemWorkspace(root, systemId, queued.systems, queued.users, signal),
        {
          timeoutMs: shutdownPublicationTimeoutMs,
          maxTimeoutMs: shutdownPublicationTimeoutMs,
          message: 'Final shared publication is still running in the Windows launcher.'
        }
      );
    return { performed: result.noChanges !== true, result };
  }
  async function releaseLeaseForShutdown(root: StorageRoot) {
    return withOperationTimeout(signal => releaseLease(root, sessionId, signal), {
      timeoutMs: shutdownLeaseReleaseTimeoutMs,
      maxTimeoutMs: shutdownLeaseReleaseTimeoutMs,
      message:
        'The shared-folder lease release did not finish within 15 seconds. Its short expiration period will still make the session recoverable.'
    });
  }
  async function disconnectForInactivity(systemId: string, root?: StorageRoot) {
    if (idleDisconnectPending.current) return;
    idleDisconnectPending.current = true;
    try {
      if (trackerWindow().__portableHost) {
        const request = await portableFetch(
          fetch,
          '/api/logoff',
          'idle logoff',
          {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            keepalive: true,
            headers: launcherHeaders()
          },
          false,
          0,
          10000
        );
        if (!request.ok)
          throw new Error('The Windows launcher did not accept the idle shutdown request.');
      }
      if (root && isPortableRoot(root) && !publicationBySystem.current.has(systemId))
        await waitForPortableStorageIdle(operation =>
          setSessionMessage(
            `The inactivity limit was reached. Waiting for ${operation} to finish before the final verified save and shutdown…`
          )
        );
      if (accessMode === 'read-only') {
        if (
          root &&
          !(await appendAudit(
            'READ-ONLY SESSION END: inactivity timeout after 15 minutes',
            systemId
          ))
        )
          throw new Error(
            'The tamper-evident audit record could not be extended before idle shutdown.'
          );
      } else if (root) {
        let publication;
        try {
          publication = await publishForShutdown(root, systemId);
        } catch (error) {
          if (!(error instanceof PortableStorageBusyError) || !isPortableRoot(root)) throw error;
          await waitForPortableStorageIdle(
            operation =>
              setSessionMessage(
                `The inactivity limit was reached. Waiting for ${operation} to finish before retrying the final verified save…`
              ),
            30_000
          );
          publication = await publishForShutdown(root, systemId);
        }
        if (
          !(await appendAudit(
            publication.performed
              ? 'FULL ACCESS SESSION IDLE: local workspace published and shared backup completed before operator disconnect'
              : 'FULL ACCESS SESSION IDLE: protected local status confirmed no pending database, evidence, or recovery changes before operator disconnect',
            systemId
          ))
        )
          throw new Error(
            'The tamper-evident audit record could not be extended after the final idle publication check.'
          );
        await releaseLeaseForShutdown(root);
      }
      if (trackerWindow().__portableHost) {
        setSessionMessage(
          'The inactivity limit was reached. The final save is complete and A.U.D.I.T. is closing.'
        );
        setSessionState('logged-off');
        const ready = await portableFetch(
          fetch,
          '/api/shutdown-ready',
          'idle shutdown ready',
          {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            keepalive: true,
            headers: launcherHeaders()
          },
          false,
          0,
          10000
        );
        if (!ready.ok)
          throw new Error('The Windows launcher could not confirm idle shutdown readiness.');
      } else {
        setSessionMessage(
          `Your ${accessMode === 'read-only' ? 'Read-Only' : 'Full Access'} session was disconnected after 15 minutes without activity.`
        );
        setSessionState('idle');
      }
    } catch (error) {
      if (trackerWindow().__portableHost) {
        void reportOperationalError(
          'Idle disconnect publication failed; protected local recovery state was retained.',
          error,
          systemId
        );
        if (accessMode === 'full') await launcherPost('/api/backup-failed', true);
        await launcherPost('/api/shutdown-ready', true);
        setSessionMessage(
          'The shared publication did not finish before the shutdown limit. The protected local workspace was retained for recovery on the next launch.'
        );
        setSessionState('logged-off');
      } else {
        const reported = await reportOperationalError(
          'Idle disconnect publication failed.',
          error,
          systemId
        );
        setSessionMessage(
          `${reported.message}\n\nThe session remains recoverable. Select Try to Reconnect after the active operation finishes.`
        );
        setSessionState('blocked');
      }
    } finally {
      idleDisconnectPending.current = false;
    }
  }
  async function prepareShutdown(reason: string) {
    if (shutdownStarted.current) return;
    shutdownStarted.current = true;
    syncAbort.current?.abort();
    const systemId = trackerWindow().__activeSystemId,
      root = rootFor(systemId);
    if (trackerWindow().__portableHost) await launcherPost('/api/browser-closing', true);
    try {
      if (root && systemId && sessionState === 'active') {
        if (accessMode === 'read-only')
          warnAuditFailure(
            await appendAudit(`READ-ONLY SESSION END: ${oneLine(reason)}`, systemId)
          );
        else {
          const publication = await publishForShutdown(root, systemId);
          warnAuditFailure(
            await appendAudit(
              publication.performed
                ? `FULL ACCESS APPLICATION SHUTDOWN: local workspace published, final backup completed; reason ${oneLine(reason)}`
                : `FULL ACCESS APPLICATION SHUTDOWN: protected local status confirmed no pending database, evidence, or recovery changes; reason ${oneLine(reason)}`,
              systemId
            )
          );
          await releaseLeaseForShutdown(root);
        }
      }
    } catch (error) {
      void reportOperationalError(
        'Final workspace publication failed; protected local recovery state was retained.',
        error,
        systemId
      );
      if (accessMode === 'full') await launcherPost('/api/backup-failed', true);
    } finally {
      await launcherPost('/api/shutdown-ready', true);
    }
  }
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
  /** The evidence type a scanned file must be signed as: its system requires that type signed, and the file is not already recorded. */
  function syncSignatureRequirement(systemId: string, filename: string, path: string) {
    return isRecordedEvidence(recordedEvidence, systemId, filename, path)
      ? undefined
      : signatureRequiredFor(
          artifactKindFromFilename(withoutReworkMarker(filename), systemId),
          signatureRequiredKindsUnder(requirementPolicyFor(systemId)),
          required => kindLabelFor(required, systemId)
        );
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
  useEffect(() => {
    const startAnotherSync = () => void openSyncScope();
    window.addEventListener('tracker:start-another-sync', startAnotherSync);
    return () => window.removeEventListener('tracker:start-another-sync', startAnotherSync);
  });
  function stopSync() {
    syncAbort.current?.abort();
    setSyncText('Stopping…');
  }
  function resetFilters() {
    setAccountFilter('Active users');
    setEmailFilter('All email statuses');
    setSaarFilter('All SAAR statuses');
    setOrgFilter('All organizations');
    setAffiliationFilter('All affiliated organizations');
    setRoleFilter('All roles');
    setPrivTypeFilter('All privileged user types');
    setStatusFilter('All statuses');
    setArtifactFilter('All artifacts');
    setComplianceFilter(complianceFilterAll);
    setQuery('');
    setDirectoryPageIndex(0);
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
  async function openReconciliation() {
    const root = rootFor(effectiveSelected);
    if (!root) {
      notify(
        'Map the selected information system folder before running reconciliation. Details: reconciliation requires access to the evidence folder. Audit: no mapped system audit log is available.',
        'warning',
        'Reconciliation Unavailable'
      );
      return;
    }
    setReconciliationIssues([]);
    setReconciliationError('');
    setReconciliationReportStatus('');
    setReconciliationSavedAt('');
    setReconciliationLoading(true);
    setModal('reconciliation');
    startProcessing('Reconciliation', 'Locating Recorded Evidence', undefined, 'files');
    try {
      const result = await refreshEvidenceLocations(root, (processed, total) =>
          updateProcessing('Locating Recorded Evidence', processed, total, undefined, 'files')
        ),
        systemRecords = users.filter(user => user.systemId === effectiveSelected),
        recordedEvidence = result.evidence.filter(item =>
          reconciliationIncludesEvidence(systemRecords, item)
        ),
        recordedRejected = result.rejected.filter(item =>
          reconciliationIncludesEvidence(systemRecords, item)
        ),
        hashedNames = new Set(
          systemRecords.flatMap(user =>
            user.artifacts
              .filter(artifact => !!artifact.sha256)
              .map(artifact => artifact.filename.toUpperCase())
          )
        ),
        hashTargets = recordedEvidence.filter(item => hashedNames.has(item.filename.toUpperCase())),
        hashResults = await mapWithConcurrency(
          hashTargets,
          4,
          async item => {
            try {
              return { item, sha256: await hashEvidenceContainer(item.ref, item.filename) };
            } catch (error) {
              return {
                item,
                error: errorDetail(
                  error,
                  'The recorded evidence could not be hashed within the safety limit.'
                )
              };
            }
          },
          {
            onCompleted: (completed, total, index) =>
              updateProcessing(
                'Hashing Recorded Evidence',
                completed,
                total,
                hashTargets[index].filename,
                'files'
              )
          }
        ),
        hashes = new Map(
          hashResults
            .filter(result => 'sha256' in result)
            .map(result => [scanPathKey(result.item.path), result.sha256!])
        ),
        hashFailures: ScanRejection[] = hashResults
          .filter(result => 'error' in result)
          .map(result => ({
            filename: result.item.filename,
            path: result.item.path,
            ref: result.item.ref,
            reason:
              result.error ?? 'The recorded evidence could not be hashed within the safety limit.'
          })),
        evidenceWithHashes = recordedEvidence.map(item => {
          const base = {
              filename: item.filename,
              path: item.path,
              folderOrganization: organizationFromFolderPath(item.path, root.name)
            },
            sha256 = hashes.get(scanPathKey(item.path));
          return sha256 ? { ...base, sha256 } : base;
        }),
        issues = [
          ...reconcileEvidence(systemRecords, evidenceWithHashes, [
            ...recordedRejected,
            ...hashFailures
          ]),
          ...possibleDuplicateUserIssues(systemRecords)
        ],
        ignoredCount =
          result.evidence.length -
          recordedEvidence.length +
          result.rejected.length -
          recordedRejected.length;
      setReconciliationIssues(issues);
      const request = outlookRequest(effectiveSelected);
      if (request) {
        const saved = savedReconciliation(
          effectiveSelected,
          issues,
          result.scanned,
          currentActor()
        );
        void saveLastResult(request, saved)
          .then(() => setLastResults(current => current && { ...current, reconciliation: saved }))
          .catch(() => undefined);
      }
      finishProcessing(
        hashFailures.length
          ? 'Reconciliation Complete With Read Errors'
          : 'Reconciliation Complete',
        result.scanned,
        result.scanned,
        `${issues.length} review item${issues.length === 1 ? '' : 's'} found; ${ignoredCount} excluded item${ignoredCount === 1 ? ' was' : 's were'} ignored; ${hashFailures.length} read error${hashFailures.length === 1 ? ' was' : 's were'} listed.`,
        'files'
      );
    } catch (error) {
      const reported = await reportOperationalError(
        'Reconciliation failed.',
        error,
        effectiveSelected,
        { fallback: 'Reconciliation could not be completed.' }
      );
      setReconciliationError(reported.message);
      failProcessing('Reconciliation Failed', reported.message);
    } finally {
      setReconciliationLoading(false);
    }
  }
  async function generateReconciliationReport() {
    const selectedSystem = system,
      root = rootFor(effectiveSelected);
    if (!selectedSystem || !root || reconciliationLoading || reconciliationError) return;
    setReconciliationReportGenerating(true);
    setReconciliationReportStatus('');
    startProcessing('Reconciliation Report', 'Generating PDF', 0, 3, 'steps');
    try {
      const generatedAtUtc = new Date().toISOString(),
        reportId = `REC-${generatedAtUtc.replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        filename = `Reconciliation-Report_${safeFilePart(selectedSystem.name, 60)}_${reportId}.pdf`,
        { createReconciliationReportPdf } = await import('./application/reconciliation-report.ts'),
        bytes = await createReconciliationReportPdf({
          reportId,
          generatedAtUtc,
          operator: currentActor(),
          applicationVersion,
          ruleSetVersion: complianceRuleSetVersion,
          informationSystem: selectedSystem.name,
          mappedFolder: root.name,
          issues: reconciliationIssues
        });
      updateProcessing('Storing Verified Report', 1, 3, filename, 'steps');
      const stored = await storeComplianceReport(root, filename, bytes);
      if (
        !(await appendAudit(
          `GENERATE RECONCILIATION REPORT: report ${reportId}; file ${stored.filename}; SHA-256 ${stored.sha256}; ${reconciliationIssues.length} findings`,
          selectedSystem.id
        ))
      )
        throw new Error('The report was stored, but its audit entry could not be written.');
      updateProcessing('Downloading Report', 2, 3, filename, 'steps');
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const link = document.createElement('a'),
        url = URL.createObjectURL(new Blob([copy], { type: 'application/pdf' }));
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setReconciliationReportStatus(`${filename} saved and downloaded. SHA-256: ${stored.sha256}`);
      finishProcessing('Reconciliation Report Complete', 3, 3, filename, 'steps');
    } catch (error) {
      const reported = await showOperationalError(
        'Reconciliation report generation failed.',
        error,
        effectiveSelected,
        { fallback: 'The reconciliation report could not be generated, stored, or downloaded.' }
      );
      setReconciliationReportStatus(reported.message);
      failProcessing('Reconciliation Report Failed', reported.message);
    } finally {
      setReconciliationReportGenerating(false);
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
  async function commitSession() {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root || sessionState !== 'active' || accessMode !== 'full') return;
    if (syncInProgress.current) return;
    syncInProgress.current = true;
    lastActivity.current = Date.now();
    let finishLauncherOperation: (() => void) | undefined;
    setSessionChangeSummary(current => ({
      ...current,
      state: 'committing',
      message: 'Publishing protected local changes and verifying the shared result…'
    }));
    startProcessing('Commit Session', 'Checking Local Changes', 0, 1, 'checks');
    try {
      finishLauncherOperation = await startLauncherProtectedOperation();
      const queued = await runQueuedEvidenceMoves(root, systemId, (done, total, label) =>
        updateProcessing('Moving Files Recorded by Changes', done, total, label, 'requests')
      );
      const result = await publishSystemWorkspace(
          root,
          systemId,
          queued.systems,
          queued.users,
          undefined,
          (phase, detail, processed = 0, total, unit) =>
            updateProcessing(
              phase,
              processed,
              total,
              detail,
              unit ?? (phase === 'Checking Local Changes' ? 'checks' : 'files')
            )
        ),
        details = [...queued.warnings, ...(result.completionErrors ?? [])].slice(0, 3).join(' | ');
      if (!result.noChanges)
        warnAuditFailure(
          await appendAudit(
            `COMMIT LOCAL WORKSPACE: ${result.evidenceFastPath ? 'database-only change; no evidence processing required' : `published ${result.publishedFiles ?? 0} verified evidence files; moved ${result.completedFiles ?? 0} local copies to the organization Complete folder`}; ${result.completionErrors?.length ?? 0} publication warnings${details ? `; ${details}` : ''}`,
            systemId
          )
        );
      const warningCount = queued.warnings.length + (result.completionErrors?.length ?? 0),
        warning = warningCount
          ? ` ${warningCount} warning${warningCount === 1 ? ' needs' : 's need'} review: ${details}`
          : '';
      if (result.noChanges) {
        setSessionChangeSummary({
          state: 'clean',
          databaseChangePending: false,
          pendingEvidenceCount: 0,
          lastCommittedAt: result.saved
        });
        finishProcessing(
          'No Pending Changes',
          1,
          1,
          'The constant-time local status record found no database, evidence, or recovery changes. The shared drive was not opened and nothing was rewritten, compressed, or verified.',
          'checks'
        );
        return;
      }
      setSessionChangeSummary({
        state: 'clean',
        databaseChangePending: false,
        pendingEvidenceCount: 0,
        lastCommittedAt: result.saved
      });
      finishProcessing(
        'Session Commit Complete',
        result.evidenceFastPath ? 1 : (result.publishedFiles ?? 0),
        result.evidenceFastPath ? 1 : (result.publishedFiles ?? 0),
        result.evidenceFastPath
          ? `Database changes were published. Evidence was unchanged, so no evidence processing ran.${warning}`
          : `The shared master database and evidence are current.${warning}`,
        result.evidenceFastPath ? 'changes' : 'files'
      );
    } catch (error) {
      const reported = await showOperationalError('Session commit failed.', error, systemId, {
        fallback: 'The local workspace remains intact and can be retried.'
      });
      setSessionChangeSummary({ state: 'attention', message: reported.detail });
      failProcessing('Session Commit Failed', reported.message);
    } finally {
      finishLauncherOperation?.();
      syncInProgress.current = false;
      lastActivity.current = Date.now();
    }
  }
  async function logOff() {
    const systemId = trackerWindow().__activeSystemId,
      root = rootFor(systemId);
    /* with no folder mapped there is nothing to publish or release, so Log Off just closes the app */ if (
      sessionState !== 'active' &&
      sessionState !== 'unmapped'
    )
      return;
    shutdownStarted.current = true;
    syncAbort.current?.abort();
    if (trackerWindow().__portableHost) {
      const request = await portableFetch(
        fetch,
        '/api/logoff',
        'operator logoff',
        {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: launcherHeaders()
        },
        false,
        0,
        10000
      );
      if (!request.ok) {
        shutdownStarted.current = false;
        setSessionMessage('The Windows launcher did not accept the logoff request.');
        setSessionState('blocked');
        return;
      }
      setSessionMessage(
        'Logoff started. You may close this window; A.U.D.I.T. will finish publishing in the system tray.'
      );
      setSessionState('logged-off');
      setModal(null);
    }
    let finalPublicationComplete = true;
    try {
      if (root && systemId) {
        if (accessMode === 'read-only')
          warnAuditFailure(await appendAudit('READ-ONLY SESSION END: operator logoff', systemId));
        else {
          const publication = await publishForShutdown(root, systemId);
          warnAuditFailure(
            await appendAudit(
              publication.performed
                ? 'FULL ACCESS OPERATOR LOG OFF: local workspace published, final shared backup completed, and shared-folder lock released'
                : 'FULL ACCESS OPERATOR LOG OFF: protected local status confirmed no pending database, evidence, or recovery changes; shared-folder lock released',
              systemId
            )
          );
          await releaseLeaseForShutdown(root);
        }
      }
    } catch (error) {
      finalPublicationComplete = false;
      void reportOperationalError(
        'Operator logoff publication failed; protected local recovery state was retained.',
        error,
        systemId
      );
      if (accessMode === 'full') await launcherPost('/api/backup-failed', true);
    } finally {
      setSessionMessage(
        trackerWindow().__portableHost
          ? finalPublicationComplete
            ? 'Logoff is complete and the application is closing.'
            : 'Background publication was not confirmed. Recovery data remains protected.'
          : `You are logged off. The ${accessMode === 'read-only' ? 'Read-Only' : 'Full Access'} session has ended.`
      );
      setSessionState('logged-off');
      setModal(null);
      await launcherPost('/api/shutdown-ready', true);
    }
  }
  async function endBlockedSession() {
    const systemId = trackerWindow().__activeSystemId,
      root = rootFor(systemId);
    shutdownStarted.current = true;
    syncAbort.current?.abort();
    if (systemId)
      void reportOperationalError(
        'Operator ended a blocked session without publishing additional changes.',
        new Error(
          'The protected local recovery workspace was retained so the next Full Access session can resume safely.'
        ),
        systemId,
        { audit: false }
      );
    if (root && accessMode === 'full')
      try {
        await releaseLeaseForShutdown(root);
      } catch {
        /* The short lease expiry remains the recovery fallback. */
      }
    if (accessMode === 'full') await launcherPost('/api/backup-failed', true);
    if (trackerWindow().__portableHost) await launcherPost('/api/logoff', true);
    setSessionMessage(
      trackerWindow().__portableHost
        ? 'The blocked session is closing. Protected local recovery data was retained.'
        : 'The blocked session ended without publishing additional changes.'
    );
    setSessionState('logged-off');
    setModal(null);
    await launcherPost('/api/shutdown-ready', true);
  }
  async function reconnect() {
    const systemId = trackerWindow().__activeSystemId,
      root = rootFor(systemId);
    if (!systemId || !root) {
      setSessionState('unmapped');
      return;
    }
    try {
      if (accessMode === 'full') {
        const lease = await acquireLease(root, sessionId);
        if (!lease.acquired) throw new SessionLeaseLostError(leaseHolderMessage(lease));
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
        } catch (error) {
          await releaseLease(root, sessionId);
          const reported = await reportOperationalError(
            'Reconnection storage verification failed.',
            error,
            systemId,
            { audit: false }
          );
          await activateReadOnlyRecovery(
            systemId,
            'Reconnection storage verification failed.',
            error,
            `Full Access was not reopened because startup integrity verification failed. Read-Only Access remains available. ${reported.message}`,
            reported.detail
          );
          return;
        }
      } else {
        const shared = await readManifestAfterStorageSettles(root);
        if (shared) await applyVerifiedSystemManifest(systemId, shared);
      }
      lastActivity.current = Date.now();
      setSessionState('active');
      setSessionMessage('');
      warnAuditFailure(
        await appendAudit(
          `${accessMode === 'read-only' ? 'READ-ONLY' : 'FULL ACCESS'} SESSION RECONNECTED`,
          systemId
        )
      );
    } catch (error) {
      const reported = await reportOperationalError(
        'Session reconnection failed.',
        error,
        systemId,
        { audit: false }
      );
      setSessionMessage(
        error instanceof PortableStorageBusyError
          ? 'The previous verified storage operation is still finishing. Wait briefly, then select Try to Reconnect again.'
          : reported.message
      );
      setSessionState('blocked');
    }
  }
  async function openRestore() {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) {
      notify(
        'Map the selected information system folder before restoring a backup. Details: the backup folder is unavailable without its mapping. Audit: no mapped system audit log is available.',
        'warning',
        'Restore Unavailable'
      );
      return;
    }
    setRestoreCandidates([]);
    setRestoreDrill(null);
    setRestoreLoading(true);
    setModal('restore');
    try {
      if (isPortableRoot(root)) {
        const response = await portableRequest(
          root,
          `backups?logical=${encodeURIComponent(systemId)}`
        );
        setRestoreCandidates((await response.json()) as RestoreCandidate[]);
      } else setRestoreCandidates(await listRestoreCandidates(root, systemId));
    } catch (error) {
      await showOperationalError('Backup listing failed.', error, systemId, {
        fallback: 'Unable to read the backup folder.'
      });
      setModal(null);
    } finally {
      setRestoreLoading(false);
    }
  }
  async function runRestoreDrill(filename: string) {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) return;
    setRestoreDrill(null);
    setRestoreDrillLoading(true);
    try {
      let result: RestoreDrillResult;
      if (isPortableRoot(root)) {
        const response = await portableRequest(
          root,
          `restore-drill?logical=${encodeURIComponent(systemId)}&file=${encodeURIComponent(filename)}`,
          { method: 'POST' }
        );
        result = (await response.json()) as RestoreDrillResult;
      } else {
        const verified = await readVerifiedBackup(root, filename, systemId),
          roundTrip = decodeTrackerManifest(JSON.parse(JSON.stringify(verified.data)));
        if (!roundTrip || roundTrip.systems.length !== 1 || roundTrip.systems[0].id !== systemId)
          throw new Error('The backup records could not be reconstructed in memory.');
        result = {
          healthy: true,
          filename,
          created: verified.created,
          systemName: roundTrip.systems[0].name,
          userCount: roundTrip.users.length,
          contentHash: verified.contentHash,
          testedAtUtc: new Date().toISOString(),
          nonDestructive: true
        };
      }
      setRestoreDrill(result);
      warnAuditFailure(
        await appendAudit(
          `NON-DESTRUCTIVE RESTORE DRILL: verified and reconstructed ${filename} in memory; ${result.userCount} users; no live records changed`,
          systemId
        )
      );
    } catch (error) {
      await showOperationalError('Non-destructive restore drill failed.', error, systemId, {
        fallback: 'The selected snapshot could not be reconstructed without modifying live records.'
      });
    } finally {
      setRestoreDrillLoading(false);
    }
  }
  async function restoreBackup(filename: string) {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) return;
    const recovering = accessMode === 'read-only' && readOnlyRecovery?.systemId === systemId;
    let recoveryLease = false;
    setRestoreSaving(true);
    startProcessing('Restore Backup', 'Verifying Selected Snapshot', 4, 'steps');
    try {
      if (recovering) {
        if (!isPortableRoot(root))
          throw new Error(
            'Guided Read-Only backup recovery requires the portable Windows launcher.'
          );
        updateProcessing('Acquiring Exclusive Recovery Session', 1, 4, filename, 'steps');
        await upgradeLauncherSession();
        trackerWindow().__trackerAccessMode = 'full';
        const lease = await acquireLease(root, sessionId);
        if (!lease.acquired) throw new SessionLeaseLostError(leaseHolderMessage(lease));
        recoveryLease = true;
      }
      let created =
          restoreCandidates.find(item => item.filename === filename)?.created ??
          new Date().toISOString(),
        data: {
          systems: SystemRecord[];
          users: UserRecord[];
          recognitionAliases: RecognitionAlias[];
        };
      if (isPortableRoot(root)) {
        const response = await portableRequest(
            root,
            `restore?logical=${encodeURIComponent(systemId)}&file=${encodeURIComponent(filename)}`,
            { method: 'POST' }
          ),
          normalized = decodeTrackerManifest(await response.json());
        if (!normalized || normalized.systems.length !== 1 || normalized.systems[0].id !== systemId)
          throw new Error('The restored database is invalid.');
        data = stripDemoData(normalized);
      } else {
        const verified = await readVerifiedBackup(root, filename, systemId);
        updateProcessing('Backing Up Current Database', 1, 4, filename, 'steps');
        await writeSystemManifest(root, systemId, systems, users);
        created = verified.created;
        data = verified.data;
      }
      updateProcessing(
        'Writing Restored Database and Backup',
        2,
        4,
        `${data.users.length} user records`,
        'steps'
      );
      const restoredSystems = [...systems.filter(item => item.id !== systemId), ...data.systems],
        restoredUsers = [...users.filter(item => item.systemId !== systemId), ...data.users],
        restoredAliases = [
          ...recognitionAliases.filter(item => item.systemId !== systemId),
          ...data.recognitionAliases
        ];
      await writeSystemManifest(
        root,
        systemId,
        restoredSystems,
        restoredUsers,
        undefined,
        restoredAliases
      );
      if (recovering) {
        updateProcessing('Verifying Restored Database And Audit Chain', 3, 4, filename, 'steps');
        const verification = await verifyMappedStorageHealth(root, systemId, true);
        recordVerificationRecovery(systemId, verification);
        setAccessMode('full');
        setReadOnlyRecovery(null);
        lastActivity.current = Date.now();
        setSessionState('active');
        setSessionMessage(
          'Full Access recovered from a verified backup under the exclusive editor lease.'
        );
        updateHealth(systemId, {
          status: 'healthy',
          lastSaved: verification.saved,
          lastBackup: verification.backup,
          message: 'The restored database, backup snapshot, and audit chain passed verification.'
        });
      }
      setSystems(restoredSystems);
      setUsers(restoredUsers);
      setRecognitionAliases(restoredAliases);
      setSelected(systemId);
      warnAuditFailure(
        await appendAudit(
          `RESTORE BACKUP: ${filename}; snapshot ${created}; restored ${data.users.length} users${recovering ? '; guided Read-Only recovery completed' : ''}`,
          systemId
        )
      );
      setModal(null);
      setSyncText('Backup Restored');
      setTimeout(() => setSyncText('Sync'), 2500);
      finishProcessing(
        'Restore Complete',
        4,
        4,
        `${data.users.length} user records restored.`,
        'steps'
      );
    } catch (error) {
      if (recovering) {
        if (recoveryLease) await releaseLease(root, sessionId).catch(() => undefined);
        await downgradeLauncherSession().catch(() => undefined);
        trackerWindow().__trackerAccessMode = 'read-only';
        setAccessMode('read-only');
        setSessionState('active');
      }
      const reported = await showOperationalError('Backup restoration failed.', error, systemId);
      updateHealth(systemId, { status: 'error', message: reported.detail });
      failProcessing('Restore Failed', reported.message);
    } finally {
      setRestoreSaving(false);
    }
  }
  async function verifyStorage() {
    const systemId = effectiveSelected,
      root = rootFor(systemId);
    if (!root) return;
    updateHealth(systemId, {
      status: 'checking',
      message: 'Verifying live database checksum, backup, and audit chain…'
    });
    startProcessing(
      'Storage Verification',
      'Verifying Live Database, Backup, and Audit Chain',
      3,
      'checks'
    );
    try {
      const result = await verifyMappedStorageHealth(root, systemId, true),
        detail = `Verified live database SHA-256 ${result.manifestSha256.slice(0, 12)}…, ${result.filename}, and ${result.auditEntries} audit entries${result.checksumInitialized ? '; established the legacy checksum baseline' : ''}${result.backupRecoveryWarning ? `; ${result.backupRecoveryWarning}` : ''}`;
      recordVerificationRecovery(systemId, result);
      updateProcessing('Recording Verification Result', 2, 3, detail, 'checks');
      updateHealth(systemId, {
        status: 'healthy',
        lastSaved: laterTimestamp(storageHealth[systemId]?.lastSaved, result.saved),
        lastBackup: result.backup,
        message: detail
      });
      warnAuditFailure(
        await appendAudit(
          `VERIFY STORAGE: live database SHA-256 ${result.manifestSha256}, newest valid backup snapshot, and audit hash chain passed integrity checks`,
          systemId
        )
      );
      finishProcessing('Storage Verification Complete', 3, 3, detail, 'checks');
    } catch (error) {
      const reported = await reportOperationalError(
        'Storage verification failed.',
        error,
        systemId,
        { audit: false }
      );
      updateHealth(systemId, { status: 'error', message: reported.detail });
      failProcessing(
        'Storage Verification Failed',
        `${reported.message}\n\nThis error was not appended to the audit chain because storage or its audit chain could not be verified; it was written to the daily text error report when that folder remained writable.`
      );
    }
  }
  async function openAuditLog() {
    const root = rootFor(effectiveSelected);
    if (!root) {
      notify(
        'Map the selected information system folder before viewing its audit log. Details: the audit directory is unavailable without its mapping. Audit: no mapped system audit log is available.',
        'warning',
        'Audit Log Unavailable'
      );
      return;
    }
    setAuditView(null);
    setAuditError('');
    setAuditLoading(true);
    setModal('audit');
    try {
      if (isPortableRoot(root)) {
        const response = await portableRequest(root, 'audit-view');
        setAuditView((await response.json()) as AuditView);
      } else {
        const result = await verifyBrowserAudit(await browserSupportDirectory(root, 'Audit Logs'));
        setAuditView({
          healthy: true,
          entries: result.entries,
          files: result.files,
          legacyFiles: result.legacyFiles,
          firstTimestamp: result.firstTimestamp,
          lastTimestamp: result.lastTimestamp,
          headHash: result.headHash,
          recent: result.recent
        });
      }
    } catch (error) {
      const reported = await reportOperationalError(
        'Audit log verification failed.',
        error,
        effectiveSelected,
        { audit: false, fallback: 'The audit log could not be read or verified.' }
      );
      setAuditError(
        `${reported.message}\n\nThis error was not appended because an unverified audit chain must not be extended.`
      );
    } finally {
      setAuditLoading(false);
    }
  }
  async function openOperatorDirectory() {
    const root = rootFor(effectiveSelected);
    if (!root || !isPortableRoot(root)) {
      notify(
        'Map the selected information system folder in the portable Windows application before viewing its Operator Directory.',
        'warning',
        'Operator Directory Unavailable'
      );
      return;
    }
    setOperatorDirectory([]);
    setOperatorDirectoryError('');
    setOperatorDirectoryLoading(true);
    setModal('operators');
    try {
      const response = await portableRequest(root, 'operators'),
        result = await decodeJsonResponse(
          response,
          'Operator directory',
          decodeOperatorDirectoryResponse,
          5 * 1024 * 1024
        );
      setOperatorDirectory(result.operators);
    } catch (error) {
      setOperatorDirectoryError(
        (
          await reportOperationalError(
            'Operator Directory verification failed.',
            error,
            effectiveSelected,
            { audit: false, fallback: 'The verified operator list could not be read.' }
          )
        ).message
      );
    } finally {
      setOperatorDirectoryLoading(false);
    }
  }
  async function downloadAuditAnchor() {
    if (!auditView || !system) return;
    try {
      const receipt = await createAuditAnchorReceipt({
        operator: currentActor(),
        applicationVersion,
        ruleSetVersion: complianceRuleSetVersion,
        system: { id: system.id, name: system.name },
        audit: {
          entries: auditView.entries,
          files: auditView.files,
          firstTimestamp: auditView.firstTimestamp,
          lastTimestamp: auditView.lastTimestamp,
          headHash: auditView.headHash
        }
      });
      downloadJsonFile(
        `${safeFilePart(system.name)}_Audit_Anchor_${receipt.record.generatedAtUtc.slice(0, 10).replaceAll('-', '')}.json`,
        receipt
      );
      warnAuditFailure(
        await appendAudit(
          `EXPORT INDEPENDENT AUDIT RECEIPT: entries ${receipt.record.audit.entries}; chain head ${receipt.record.audit.headHash}; receipt SHA-256 ${receipt.recordSha256}`,
          system.id
        )
      );
    } catch (error) {
      await showOperationalError('Independent audit receipt generation failed.', error, system.id, {
        fallback: 'The independent audit receipt could not be generated.'
      });
    }
  }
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
  const modalLabel =
    modal === 'systems'
      ? 'Manage Information Systems'
      : modal === 'organizations'
        ? 'Manage Organizations'
        : modal === 'contacts'
          ? 'Organization Contacts'
          : modal === 'share'
            ? 'Share with Organizations'
            : modal === 'organization-status'
              ? 'Organization Status File'
              : modal === 'archived'
                ? 'Archived Systems'
                : modal === 'add'
                  ? 'Add User'
                  : modal === 'messages'
                    ? 'Prepare Compliance Email'
                    : modal === 'report'
                      ? 'Compliance Snapshot'
                      : modal === 'user'
                        ? 'User Record'
                        : modal === 'renamer'
                          ? 'Document Renamer'
                          : modal === 'unarchive'
                            ? 'Unarchive Evidence'
                            : modal === 'reconciliation'
                              ? 'Reconciliation'
                              : modal === 'sync-review'
                                ? 'Review Sync Results'
                                : modal === 'last-results'
                                  ? 'Last Results'
                                  : modal === 'restore'
                                    ? 'Restore Backup'
                                    : modal === 'audit'
                                      ? 'Audit Log'
                                      : modal === 'operators'
                                        ? 'Operator Directory'
                                        : modal === 'colors'
                                          ? 'Color Scheme'
                                          : 'A.U.D.I.T. Dialog';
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
      <section className="stats">
        <article>
          <span>Active Users</span>
          <strong>{stats.activeUsers}</strong>
          <small>{system ? `In ${system.name}` : 'No System Selected'}</small>
        </article>
        <button className="stat-card ok" onClick={() => showCompliance(complianceLabels.compliant)}>
          <span>Compliant Users</span>
          <strong>{stats.compliantUsers}</strong>
          <small>All Required Artifacts Current</small>
        </button>
        <button
          className="stat-card bad"
          onClick={() => showCompliance(complianceLabels.notCompliant)}
        >
          <span>Non-Compliant Users</span>
          <strong>{stats.nonCompliantUsers}</strong>
          <small>One or More Missing or Overdue</small>
        </button>
        <button className="stat-card due-soon" onClick={() => openMessages('Due Within 30 Days')}>
          <span>Users {dueSoonLabelFor([effectiveSelected])}</span>
          <strong>{stats.due.users}</strong>
          <small>{issueItemsLabel(stats.due, 'due')}</small>
        </button>
        <button className="stat-card overdue-card" onClick={() => openMessages('Overdue')}>
          <span>Users Overdue</span>
          <strong>{stats.overdue.users}</strong>
          <small>{issueItemsLabel(stats.overdue, 'overdue')}</small>
        </button>
        <button className="stat-card bad" onClick={() => openMessages('Missing')}>
          <span>Users Missing Items</span>
          <strong>{stats.missing.users}</strong>
          <small>{issueItemsLabel(stats.missing, 'missing')}</small>
        </button>
      </section>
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
      <section className="directory" id="user-directory" tabIndex={-1} aria-label="User Directory">
        <DirectoryHeader
          title={system?.name}
          canWrite={canWrite}
          hasSystem={!!system}
          hasUsers={!!systemUsers.length}
          hasVisibleUsers={!!visible.length}
          query={query}
          accountFilter={accountFilter}
          emailFilter={emailFilter}
          saarFilter={saarFilter}
          organizationFilter={orgFilter}
          affiliationFilter={affiliationFilter}
          roleFilter={roleFilter}
          privilegedTypeFilter={privTypeFilter}
          artifactFilter={artifactFilter}
          statusFilter={statusFilter}
          complianceFilter={complianceFilter}
          setComplianceFilter={setComplianceFilter}
          organizations={orgs}
          affiliatedOrganizations={affiliatedOrganizations}
          privilegedTypes={privilegedTypes}
          artifactKinds={evidenceKindsFor(effectiveSelected)}
          kindLabels={kindLabelsFor(effectiveSelected)}
          roleLabels={{
            General: roleLabelFor('General', effectiveSelected),
            Privileged: roleLabelFor('Privileged', effectiveSelected)
          }}
          dueSoonLabel={dueSoonLabelFor([effectiveSelected])}
          directoryColumns={systemColumns}
          visibleColumnKinds={shownColumnKinds}
          setQuery={setQuery}
          setAccountFilter={setAccountFilter}
          setEmailFilter={setEmailFilter}
          setSaarFilter={setSaarFilter}
          setOrganizationFilter={setOrgFilter}
          setAffiliationFilter={setAffiliationFilter}
          setRoleFilter={setRoleFilter}
          setPrivilegedTypeFilter={setPrivTypeFilter}
          setArtifactFilter={setArtifactFilter}
          setStatusFilter={setStatusFilter}
          setVisibleColumnKinds={chooseColumns}
          onFiltersChanged={() => setDirectoryPageIndex(0)}
          onReset={resetFilters}
          onSnapshot={() => setModal('share')}
          onContacts={() => setModal('contacts')}
          onExport={exportDirectoryCsv}
          onAdd={() => setModal('add')}
        />
        <div className="table-wrap">
          <DirectoryPagination
            {...directoryPage}
            pageSize={directoryRowsPerPage}
            onPage={setDirectoryPageIndex}
            onPageSize={changeDirectoryPageSize}
          />
          <table className={shownColumns.length > 3 ? 'wide-directory' : ''}>
            <thead>
              <tr>
                <th>User</th>
                <th>Account Status</th>
                <th>Compliance</th>
                <th>Organization</th>
                <th>Role</th>
                {roleFilter !== 'General' && <th>Privileged User Type</th>}
                {shownColumns.map(([label, kind]) => (
                  <th key={kind}>{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {directoryPage.items.map(u => (
                <tr key={u.id}>
                  <td>
                    <button className="user-link" onClick={() => openUser(u)}>
                      {u.last}, {u.first} {u.middle}
                    </button>
                    <small>
                      {u.email || (
                        <span className="status missing">
                          Official Email Missing · Manual Entry Required
                        </span>
                      )}
                    </small>
                  </td>
                  <td>
                    <span className={`status ${u.disabled ? 'missing' : 'current'}`}>
                      {u.disabled ? 'Disabled' : 'Active'}
                    </span>
                  </td>
                  <td>
                    <ComplianceBadge user={u} asOf={directoryAsOf} />
                  </td>
                  <td>{u.organization}</td>
                  <td>
                    <div className="tags">
                      {u.roles.map(r => (
                        <span key={r}>{roleLabelFor(r, u.systemId)}</span>
                      ))}
                    </div>
                  </td>
                  {roleFilter !== 'General' && (
                    <td>
                      {u.privilegedTypes.length ? (
                        <div className="tags">
                          {u.privilegedTypes.map(type => (
                            <span key={type}>{type}</span>
                          ))}
                        </div>
                      ) : (
                        <span>—</span>
                      )}
                    </td>
                  )}
                  {shownColumns.map(([, kind]) => {
                    if (!requirementAppliesToUser(u, kind))
                      return (
                        <td key={kind}>
                          <span className="status not-applicable">N/A</span>
                        </td>
                      );
                    const status = statusFor(u, kind, directoryAsOf),
                      exception = u.disabled ? undefined : exceptionFor(u, kind, directoryAsOf);
                    return (
                      <td key={kind}>
                        <Status
                          kind={kind}
                          value={status}
                          days={
                            status === 'Overdue'
                              ? daysOverdueFor(u, kind, directoryAsOf)
                              : undefined
                          }
                          dueDays={
                            status === 'Current'
                              ? daysUntilDueFor(u, kind, directoryAsOf)
                              : undefined
                          }
                        />
                        {exception && (
                          <small className="exception-note">
                            Exception through {calendarDateLabel(exception.expiresOn)}
                          </small>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {!visible.length && (
            <div className="empty">
              {system
                ? 'No users match these filters.'
                : 'Add an information system in Manage Systems to begin.'}
            </div>
          )}
          <DirectoryPagination
            {...directoryPage}
            pageSize={directoryRowsPerPage}
            onPage={setDirectoryPageIndex}
            onPageSize={changeDirectoryPageSize}
          />
        </div>
      </section>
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
        <AccessibleModal
          label={modalLabel}
          onClose={() => setModal(null)}
          closeDisabled={restoreSaving}
          backdropClassName={modal === 'evidence' ? 'evidence-backdrop' : ''}
          contentClassName={modal === 'evidence' || modal === 'renamer' ? 'evidence-modal' : ''}
        >
          {system && (
            <SystemTimeZoneGate
              system={system}
              editorReady={
                accessMode === 'full' &&
                sessionState === 'active' &&
                !modal &&
                !!rootFor(system.id) &&
                trackerWindow().__activeSystemId === system.id
              }
              onSave={async timeZone => {
                await updateInformationSystem({ ...system, timeZone });
              }}
            />
          )}
          {modal === 'systems' && (
            <Suspense fallback={null}>
              <SystemsModal
                systems={systems}
                users={users}
                setSystems={setSystems}
                folderNames={folderNames}
                activeSystemId={effectiveSelected}
                onMap={systemId => void mapFolder(systemId)}
                onEdit={updateInformationSystem}
                onDelete={deleteInformationSystem}
              />
            </Suspense>
          )}{' '}
          {((modal === 'organizations' && rootFor(effectiveSelected)) || modal === 'contacts') &&
            system && (
              <OrganizationContactsModal
                key={modal}
                system={system}
                users={systemUsers}
                services={organizationServices}
                canWrite={canWrite}
                manage={modal === 'organizations'}
                onContacts={async organizationContacts => {
                  await updateInformationSystem({ ...system, organizationContacts });
                }}
              />
            )}{' '}
          {modal === 'organization-status' && system && (
            <OrganizationStatusModal
              system={system}
              users={systemUsers}
              services={organizationServices}
              initialOrganization={statusOrganization}
            />
          )}{' '}
          {modal === 'share' && system && (
            <ShareWithOrganizationsModal
              system={system}
              users={systemUsers}
              services={organizationServices}
              onPdf={(organizations, emailing) => {
                setReportPreset({ systemIds: [system.id], organizations, emailing });
                setModal('report');
              }}
              onStatusFile={organization => {
                setStatusOrganization(organization);
                setModal('organization-status');
              }}
            />
          )}{' '}
          {modal === 'archived' && <Archived systems={systems} users={users} onUser={openUser} />}{' '}
          {modal === 'add' && system && (
            <Suspense fallback={null}>
              <AddUser
                system={system}
                organizations={orgs}
                existingEmails={users
                  .filter(item => item.systemId === system.id)
                  .map(item => item.email)}
                onAdd={u => {
                  setUsers(x => [...x, u]);
                  setModal(null);
                }}
              />
            </Suspense>
          )}{' '}
          {modal === 'messages' && (
            <Suspense fallback={null}>
              <MessageAutomation
                key={`${messagePreset}:${effectiveSelected}`}
                systems={systems}
                users={users}
                initialState={messagePreset}
                initialSystem={effectiveSelected}
                onRecordNotices={recordNotificationDraft}
              />
            </Suspense>
          )}{' '}
          {modal === 'report' && (
            <Suspense fallback={null}>
              <ComplianceReportModal
                systems={systems}
                users={users}
                preset={reportPreset}
                onProcessing={setProcessing}
                persistSystem={async systemId => {
                  const root = rootFor(systemId);
                  if (!root) throw new Error('The selected system folder is not mapped.');
                  await writeSystemManifest(root, systemId, systems, users);
                }}
              />
            </Suspense>
          )}{' '}
          {modal === 'user' && activeUser && system && (
            <Suspense fallback={null}>
              <UserModal
                user={activeUser}
                system={systems.find(s => s.id === activeUser.systemId) ?? system}
                organizations={orgs}
                onSave={saveUser}
                onSaved={() => setModal(null)}
                onEditInfo={editUserInformation}
                onDelete={deleteUserRecord}
                onPreview={(user, artifact) => void openEvidenceLocation(user, artifact)}
                onPrepareNotification={prepareIndividualNotificationDraft}
              />
            </Suspense>
          )}{' '}
          {modal === 'renamer' && system && rootFor(effectiveSelected) && (
            <Suspense fallback={null}>
              <DocumentRenamerModal
                key={effectiveSelected}
                system={system}
                users={systemUsers}
                root={rootFor(effectiveSelected)!}
                onProcessing={setProcessing}
              />
            </Suspense>
          )}{' '}
          {modal === 'unarchive' && system && rootFor(effectiveSelected) && (
            <Suspense fallback={null}>
              <EvidenceUnarchiveModal
                key={effectiveSelected}
                system={system}
                root={rootFor(effectiveSelected)!}
                onProcessing={setProcessing}
              />
            </Suspense>
          )}{' '}
          {modal === 'reconciliation' && (
            <Suspense fallback={null}>
              <ReconciliationModal
                issues={reconciliationIssues}
                loading={reconciliationLoading}
                error={reconciliationError}
                reportGenerating={reconciliationReportGenerating}
                reportStatus={reconciliationReportStatus}
                onGenerateReport={() => void generateReconciliationReport()}
                savedAt={reconciliationSavedAt}
                onRunAgain={() => void openReconciliation()}
              />
            </Suspense>
          )}{' '}
          {modal === 'last-results' && (
            <LastResultsPanel
              results={lastResults?.systemId === effectiveSelected ? lastResults : null}
              onOpenSync={() => setModal('sync-review')}
              onOpenReconciliation={() => {
                const saved = lastResults?.reconciliation;
                if (!saved) return;
                setReconciliationIssues(saved.issues);
                setReconciliationError('');
                setReconciliationLoading(false);
                setReconciliationReportStatus('');
                setReconciliationSavedAt(saved.savedAtUtc);
                setModal('reconciliation');
              }}
              onDiscard={kind => void discardLastResult(kind)}
            />
          )}{' '}
          {modal === 'sync-review' && pendingSync && (
            <Suspense fallback={null}>
              <SyncReview
                key={`${pendingSync.systemId}:${pendingSync.candidates.length}:${pendingSync.newUsers.length}:${pendingCleanupCount}`}
                pending={pendingSync}
                busy={processing?.state === 'running'}
                onApply={(
                  candidateIds,
                  reactivationUserIds,
                  discoveredUsers,
                  archiveIds,
                  zipIds,
                  reworkIds,
                  collisionResolutions
                ) =>
                  void applyVerifiedSync(
                    candidateIds,
                    reactivationUserIds,
                    discoveredUsers,
                    archiveIds,
                    zipIds,
                    reworkIds,
                    collisionResolutions
                  )
                }
              />
            </Suspense>
          )}{' '}
          {modal === 'restore' && (
            <Suspense fallback={null}>
              <RestoreModal
                candidates={restoreCandidates}
                loading={restoreLoading}
                saving={restoreSaving}
                drill={restoreDrill}
                drillLoading={restoreDrillLoading}
                onDrill={filename => void runRestoreDrill(filename)}
                onRestore={filename => void restoreBackup(filename)}
              />
            </Suspense>
          )}{' '}
          {modal === 'audit' && (
            <Suspense fallback={null}>
              <AuditLogModal
                view={auditView}
                loading={auditLoading}
                error={auditError}
                onExportReceipt={() => void downloadAuditAnchor()}
              />
            </Suspense>
          )}{' '}
          {modal === 'colors' && (
            <Suspense fallback={null}>
              <ColorSchemeModal choice={colorScheme} onChoose={setColorScheme} />
            </Suspense>
          )}{' '}
          {modal === 'operators' && (
            <Suspense fallback={null}>
              <OperatorDirectoryModal
                operators={operatorDirectory}
                loading={operatorDirectoryLoading}
                error={operatorDirectoryError}
              />
            </Suspense>
          )}
        </AccessibleModal>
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
