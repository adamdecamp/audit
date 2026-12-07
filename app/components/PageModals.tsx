import { Suspense, lazy, type Dispatch, type SetStateAction } from 'react';
import { type AccessMode } from '../lib/session-utils.ts';
import { AccessibleModal } from './AccessibleModal.tsx';
import { Archived } from './TrackerViewParts.tsx';
import {
  type Artifact,
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import {
  type AuditView,
  type CollisionResolution,
  type PendingSync,
  type PortableRoot,
  type StorageRoot,
  type SyncNewUser
} from '../application/tracker-workflow-types.ts';
import { type ColorSchemeChoice } from '../lib/color-schemes.ts';
import { type LastResultKind } from '../application/last-results.ts';
import { LastResultsPanel, type LastResultsState } from './LastResultsPanel.tsx';
import {
  type NotificationIssue,
  type NotificationState
} from '../application/notification-utils.ts';
import { type PendingEvidenceMove } from '../domain/pending-evidence-moves.ts';
import { type ProcessingStatus } from './ProcessingPanel.tsx';
import { type OperatorDirectoryEntry } from '../infrastructure/portable-contracts.ts';
import { OrganizationContactsModal } from './OrganizationsModal.tsx';
import { OrganizationStatusModal } from './OrganizationStatusModal.tsx';
import { type ReconciliationIssue } from '../application/workflow-utils.ts';
import { type ReportPreset, organizationServices } from '../services/report-presets.ts';
import { type RestoreCandidate, type RestoreDrillResult } from './RecoveryPanel.tsx';
import { ShareWithOrganizationsModal } from './ShareWithOrganizationsModal.tsx';
import { SystemTimeZoneGate } from './TimeZonePrompt.tsx';
import { rootFor, trackerWindow } from '../services/storage-session.ts';

const SyncReview = lazy(() =>
    import('./SyncReview.tsx').then(module => ({ default: module.SyncReview }))
  ),
  DocumentRenamerModal = lazy(() =>
    import('./DocumentRenamerModal.tsx').then(module => ({
      default: module.DocumentRenamerModal
    }))
  ),
  SystemsModal = lazy(() =>
    import('./SystemsModal.tsx').then(module => ({ default: module.SystemsModal }))
  ),
  EvidenceUnarchiveModal = lazy(() =>
    import('./EvidenceUnarchiveModal.tsx').then(module => ({
      default: module.EvidenceUnarchiveModal
    }))
  ),
  AddUser = lazy(() => import('./AddUser.tsx').then(module => ({ default: module.AddUser }))),
  UserModal = lazy(() => import('./UserModal.tsx').then(module => ({ default: module.UserModal }))),
  MessageAutomation = lazy(() =>
    import('./MessageAutomation.tsx').then(module => ({
      default: module.MessageAutomation
    }))
  ),
  ComplianceReportModal = lazy(() =>
    import('./ComplianceReportModal.tsx').then(module => ({
      default: module.ComplianceReportModal
    }))
  );
/** Loads the pop-up windows in the background once the page is idle, so the first open is instant without slowing startup. */
export function preloadPopupWindows() {
  void import('./SyncReview.tsx');
  void import('./DocumentRenamerModal.tsx');
  void import('./SystemsModal.tsx');
  void import('./EvidenceUnarchiveModal.tsx');
  void import('./AddUser.tsx');
  void import('./UserModal.tsx');
  void import('./MessageAutomation.tsx');
  void import('./ComplianceReportModal.tsx');
}
const ColorSchemeModal = lazy(() =>
  import('./ColorSchemeModal.tsx').then(module => ({ default: module.ColorSchemeModal }))
);
const RestoreModal = lazy(() =>
    import('./RecoveryPanel.tsx').then(module => ({ default: module.RestoreModal }))
  ),
  AuditLogModal = lazy(() =>
    import('./OperationalPanels.tsx').then(module => ({ default: module.AuditLogModal }))
  ),
  OperatorDirectoryModal = lazy(() =>
    import('./OperationalPanels.tsx').then(module => ({
      default: module.OperatorDirectoryModal
    }))
  ),
  ReconciliationModal = lazy(() =>
    import('./OperationalPanels.tsx').then(module => ({
      default: module.ReconciliationModal
    }))
  );

export type PageModalsProps = {
  accessMode: AccessMode;
  activeUser: UserRecord | null;
  applyVerifiedSync: (
    candidateIds: string[],
    reactivationUserIds: string[],
    discoveredUsers: SyncNewUser[],
    archiveIds: string[],
    zipIds: string[],
    reworkIds: string[],
    collisionResolutions: CollisionResolution[]
  ) => Promise<void>;
  auditError: string;
  auditLoading: boolean;
  auditView: AuditView | null;
  canWrite: boolean;
  colorScheme: ColorSchemeChoice;
  deleteInformationSystem: (systemId: string) => Promise<void>;
  deleteUserRecord: (user: UserRecord, justification: string) => Promise<void>;
  discardLastResult: (kind: LastResultKind) => Promise<void>;
  downloadAuditAnchor: () => Promise<void>;
  editUserInformation: (
    previous: UserRecord,
    input: Pick<
      UserRecord,
      'last' | 'first' | 'middle' | 'email' | 'organization' | 'affiliatedOrganizations'
    >
  ) => Promise<UserRecord>;
  effectiveSelected: string;
  folderNames: Record<string, string>;
  generateReconciliationReport: () => Promise<void>;
  lastResults: LastResultsState | null;
  mapFolder: (
    targetSystemId?: string
  ) => Promise<{ handle: FileSystemDirectoryHandle | PortableRoot; systemId: string } | undefined>;
  messagePreset: NotificationState;
  modal:
    | 'organizations'
    | 'user'
    | 'systems'
    | 'contacts'
    | 'share'
    | 'organization-status'
    | 'archived'
    | 'add'
    | 'report'
    | 'messages'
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
    | null;
  openEvidenceLocation: (user: UserRecord, artifact: Artifact) => Promise<void>;
  openReconciliation: () => Promise<void>;
  openUser: (u: UserRecord) => void;
  operatorDirectory: OperatorDirectoryEntry[];
  operatorDirectoryError: string;
  operatorDirectoryLoading: boolean;
  orgs: string[];
  pendingCleanupCount: number;
  pendingSync: PendingSync | null;
  prepareIndividualNotificationDraft: (
    user: UserRecord,
    issues: NotificationIssue[],
    ccContactIds?: string[]
  ) => Promise<{ user: UserRecord; message: string }>;
  processing: ProcessingStatus | null;
  reconciliationError: string;
  reconciliationIssues: ReconciliationIssue[];
  reconciliationLoading: boolean;
  reconciliationReportGenerating: boolean;
  reconciliationReportStatus: string;
  reconciliationSavedAt: string;
  recordNotificationDraft: (
    userIds: string[],
    state: NotificationState,
    artifact: string,
    batchNumber: number,
    batchTotal: number
  ) => Promise<void>;
  reportPreset: ReportPreset | undefined;
  restoreBackup: (filename: string) => Promise<void>;
  restoreCandidates: RestoreCandidate[];
  restoreDrill: RestoreDrillResult | null;
  restoreDrillLoading: boolean;
  restoreLoading: boolean;
  restoreSaving: boolean;
  runRestoreDrill: (filename: string) => Promise<void>;
  saveUser: (
    u: UserRecord,
    action: string,
    uploaded?: Artifact[],
    moves?: PendingEvidenceMove[]
  ) => Promise<void>;
  sessionState: 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';
  setColorScheme: Dispatch<SetStateAction<ColorSchemeChoice>>;
  setModal: Dispatch<
    SetStateAction<
      | 'organizations'
      | 'user'
      | 'systems'
      | 'contacts'
      | 'share'
      | 'organization-status'
      | 'archived'
      | 'add'
      | 'report'
      | 'messages'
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
    >
  >;
  setProcessing: (action: SetStateAction<ProcessingStatus | null>) => void;
  setReconciliationError: Dispatch<SetStateAction<string>>;
  setReconciliationIssues: Dispatch<SetStateAction<ReconciliationIssue[]>>;
  setReconciliationLoading: Dispatch<SetStateAction<boolean>>;
  setReconciliationReportStatus: Dispatch<SetStateAction<string>>;
  setReconciliationSavedAt: Dispatch<SetStateAction<string>>;
  setReportPreset: Dispatch<SetStateAction<ReportPreset | undefined>>;
  setStatusOrganization: Dispatch<SetStateAction<string>>;
  setSystems: Dispatch<SetStateAction<SystemRecord[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  statusOrganization: string;
  system: SystemRecord | undefined;
  systemUsers: UserRecord[];
  systems: SystemRecord[];
  updateInformationSystem: (next: SystemRecord) => Promise<boolean>;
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

/** The pop-up window the page has open, each loaded on first use inside its own Suspense boundary. */
export function PageModals({
  accessMode,
  activeUser,
  applyVerifiedSync,
  auditError,
  auditLoading,
  auditView,
  canWrite,
  colorScheme,
  deleteInformationSystem,
  deleteUserRecord,
  discardLastResult,
  downloadAuditAnchor,
  editUserInformation,
  effectiveSelected,
  folderNames,
  generateReconciliationReport,
  lastResults,
  mapFolder,
  messagePreset,
  modal,
  openEvidenceLocation,
  openReconciliation,
  openUser,
  operatorDirectory,
  operatorDirectoryError,
  operatorDirectoryLoading,
  orgs,
  pendingCleanupCount,
  pendingSync,
  prepareIndividualNotificationDraft,
  processing,
  reconciliationError,
  reconciliationIssues,
  reconciliationLoading,
  reconciliationReportGenerating,
  reconciliationReportStatus,
  reconciliationSavedAt,
  recordNotificationDraft,
  reportPreset,
  restoreBackup,
  restoreCandidates,
  restoreDrill,
  restoreDrillLoading,
  restoreLoading,
  restoreSaving,
  runRestoreDrill,
  saveUser,
  sessionState,
  setColorScheme,
  setModal,
  setProcessing,
  setReconciliationError,
  setReconciliationIssues,
  setReconciliationLoading,
  setReconciliationReportStatus,
  setReconciliationSavedAt,
  setReportPreset,
  setStatusOrganization,
  setSystems,
  setUsers,
  statusOrganization,
  system,
  systemUsers,
  systems,
  updateInformationSystem,
  users,
  writeSystemManifest
}: PageModalsProps) {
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
  return (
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
  );
}
