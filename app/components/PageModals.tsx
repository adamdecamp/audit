import {
  Suspense,
  lazy,
  type Dispatch,
  type JSXElementConstructor,
  type SetStateAction
} from 'react';
import { type LastResultKind } from '../application/last-results.ts';
import { type NotificationState } from '../application/notification-utils.ts';
import type { OrganizationNoticeEntry } from '../application/organization-notice.ts';
import type { ContactView } from './MessageAutomation.tsx';
import { type AuditView, type PendingSync } from '../application/tracker-workflow-types.ts';
import { type ReconciliationIssue } from '../application/workflow-utils.ts';
import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import { type OperatorDirectoryEntry } from '../infrastructure/portable-contracts.ts';
import { type ColorSchemeChoice } from '../lib/color-schemes.ts';
import { type AccessMode } from '../lib/session-utils.ts';
import { type SessionState } from '../services/page-context.ts';
import { organizationServices, type ReportPreset } from '../services/report-presets.ts';
import { rootFor, trackerWindow } from '../services/storage-session.ts';
import { AccessibleModal } from './AccessibleModal.tsx';
import { dialogLabelFor, type PageModal } from './dialog-labels.ts';
import { LastResultsPanel, type LastResultsState } from './LastResultsPanel.tsx';
import { OrganizationContactsModal } from './OrganizationsModal.tsx';
import { OrganizationStatusModal } from './OrganizationStatusModal.tsx';
import { type ProcessingStatus } from './ProcessingPanel.tsx';
import { type RestoreCandidate, type RestoreDrillResult } from './RecoveryPanel.tsx';
import { ShareWithOrganizationsModal } from './ShareWithOrganizationsModal.tsx';
import { SystemTimeZoneGate } from './TimeZonePrompt.tsx';
import { Archived } from './TrackerViewParts.tsx';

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

type Setter<T> = Dispatch<SetStateAction<T>>;
type PropOf<C, K extends string> =
  C extends JSXElementConstructor<infer P> ? (K extends keyof P ? P[K] : never) : never;
type Async<F> = F extends (...args: infer A) => unknown ? (...args: A) => Promise<unknown> : never;

/** What the pop-up windows read from the page: its state, setters, and the operations they start. */
export type PageModalsProps = {
  modal: PageModal;
  setModal: Setter<PageModal | null>;
  accessMode: AccessMode;
  sessionState: SessionState;
  canWrite: boolean;
  system: SystemRecord | undefined;
  systems: SystemRecord[];
  setSystems: Setter<SystemRecord[]>;
  users: UserRecord[];
  setUsers: Setter<UserRecord[]>;
  systemUsers: UserRecord[];
  orgs: string[];
  effectiveSelected: string;
  folderNames: Record<string, string>;
  activeUser: UserRecord | null;
  openUser: (user: UserRecord) => void;
  mapFolder: (systemId: string) => Promise<unknown>;
  updateInformationSystem: PropOf<typeof SystemsModal, 'onEdit'>;
  deleteInformationSystem: PropOf<typeof SystemsModal, 'onDelete'>;
  statusOrganization: string;
  setStatusOrganization: Setter<string>;
  reportPreset: ReportPreset | undefined;
  setReportPreset: Setter<ReportPreset | undefined>;
  messagePreset: NotificationState;
  messageView: ContactView;
  prepareOrganizationNoticeDraft: (
    systemId: string,
    organization: string,
    entries: OrganizationNoticeEntry[]
  ) => Promise<{ message: string }>;
  recordNotificationDraft: PropOf<typeof MessageAutomation, 'onRecordNotices'>;
  processing: ProcessingStatus | null;
  setProcessing: PropOf<typeof DocumentRenamerModal, 'onProcessing'>;
  writeSystemManifest: (
    root: NonNullable<ReturnType<typeof rootFor>>,
    systemId: string,
    systems: SystemRecord[],
    users: UserRecord[]
  ) => Promise<unknown>;
  saveUser: PropOf<typeof UserModal, 'onSave'>;
  editUserInformation: PropOf<typeof UserModal, 'onEditInfo'>;
  deleteUserRecord: PropOf<typeof UserModal, 'onDelete'>;
  openEvidenceLocation: Async<PropOf<typeof UserModal, 'onPreview'>>;
  prepareIndividualNotificationDraft: PropOf<typeof UserModal, 'onPrepareNotification'>;
  reconciliationIssues: ReconciliationIssue[];
  setReconciliationIssues: Setter<ReconciliationIssue[]>;
  reconciliationLoading: boolean;
  setReconciliationLoading: Setter<boolean>;
  reconciliationError: string;
  setReconciliationError: Setter<string>;
  reconciliationReportGenerating: boolean;
  reconciliationReportStatus: string;
  setReconciliationReportStatus: Setter<string>;
  reconciliationSavedAt: string;
  setReconciliationSavedAt: Setter<string>;
  openReconciliation: () => Promise<unknown>;
  generateReconciliationReport: () => Promise<unknown>;
  lastResults: LastResultsState | null;
  discardLastResult: (kind: LastResultKind) => Promise<unknown>;
  pendingSync: PendingSync | null;
  pendingCleanupCount: number;
  applyVerifiedSync: Async<PropOf<typeof SyncReview, 'onApply'>>;
  restoreCandidates: RestoreCandidate[];
  restoreLoading: boolean;
  restoreSaving: boolean;
  restoreDrill: RestoreDrillResult | null;
  restoreDrillLoading: boolean;
  runRestoreDrill: (filename: string) => Promise<unknown>;
  restoreBackup: (filename: string) => Promise<unknown>;
  auditView: AuditView | null;
  auditLoading: boolean;
  auditError: string;
  downloadAuditAnchor: () => Promise<unknown>;
  colorScheme: ColorSchemeChoice;
  setColorScheme: Setter<ColorSchemeChoice>;
  operatorDirectory: OperatorDirectoryEntry[];
  operatorDirectoryLoading: boolean;
  operatorDirectoryError: string;
};

/** The open pop-up window, each loaded on first use inside its own Suspense boundary. */
export function PageModals(props: PageModalsProps) {
  const {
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
    messageView,
    prepareOrganizationNoticeDraft,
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
  } = props;
  const modalLabel = dialogLabelFor(modal);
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
            onNoticePolicies={async organizationNoticePolicies => {
              await updateInformationSystem({ ...system, organizationNoticePolicies });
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
            key={`${messagePreset}:${messageView}:${effectiveSelected}`}
            systems={systems}
            users={users}
            initialState={messagePreset}
            initialSystem={effectiveSelected}
            initialView={messageView}
            onShareWithOrganizations={system ? () => setModal('share') : undefined}
            onRecordNotices={recordNotificationDraft}
            onOrganizationNotice={async (systemId, organization, entries) =>
              (await prepareOrganizationNoticeDraft(systemId, organization, entries)).message
            }
            onIndividualDraft={async (user, issues) =>
              (await prepareIndividualNotificationDraft(user, issues, [])).message
            }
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
