import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import {
  dueSoonLabelFor,
  evidenceKindsFor,
  kindLabelsFor,
  roleLabelFor
} from '../domain/user-requirements.ts';
import { type useDirectoryState, type useDirectoryView } from '../hooks/useDirectoryState.ts';
import { DirectoryHeader } from './DirectoryHeader.tsx';
import { type PageModal } from './dialog-labels.ts';
import { DirectoryPagination } from './TrackerViewParts.tsx';
import { UserDirectoryTable } from './UserDirectoryTable.tsx';

/** What the User Directory section reads from the page besides the directory's own state and view. */
export type UserDirectoryProps = {
  directory: ReturnType<typeof useDirectoryState> & ReturnType<typeof useDirectoryView>;
  system: SystemRecord | undefined;
  systemUsers: UserRecord[];
  canWrite: boolean;
  effectiveSelected: string;
  orgs: string[];
  affiliatedOrganizations: string[];
  privilegedTypes: string[];
  /** The whole minute the directory's statuses are evaluated at. */
  directoryAsOfMinute: number;
  setModal: (modal: PageModal) => void;
  exportDirectoryCsv: () => void;
  openUser: (user: UserRecord) => void;
};

/** The User Directory: its filters, its pages of users, and what shows when none match. */
export function UserDirectory({
  directory,
  system,
  systemUsers,
  canWrite,
  effectiveSelected,
  orgs,
  affiliatedOrganizations,
  privilegedTypes,
  directoryAsOfMinute,
  setModal,
  exportDirectoryCsv,
  openUser
}: UserDirectoryProps) {
  const {
    query,
    setQuery,
    accountFilter,
    setAccountFilter,
    roleFilter,
    setRoleFilter,
    setPrivTypeFilter,
    setOrgFilter,
    setAffiliationFilter,
    statusFilter,
    setStatusFilter,
    complianceFilter,
    setComplianceFilter,
    setArtifactFilter,
    setDirectoryPageIndex,
    directoryRowsPerPage,
    emailFilter,
    setEmailFilter,
    saarFilter,
    setSaarFilter,
    resetFilters,
    changeDirectoryPageSize,
    orgFilter,
    affiliationFilter,
    privTypeFilter,
    artifactFilter,
    visible,
    columnChoices,
    shownColumnKinds,
    chooseColumns,
    shownColumns,
    directoryPage
  } = directory;
  return (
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
        directoryColumns={columnChoices}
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
        <UserDirectoryTable
          users={directoryPage.items}
          shownColumns={shownColumns}
          showPrivilegedType={roleFilter !== 'General'}
          directoryAsOfMinute={directoryAsOfMinute}
          onOpenUser={openUser}
        />
        {!visible.length && (
          <div className="empty">
            {!system
              ? 'Add an information system in Manage Systems to begin.'
              : systemUsers.length
                ? 'No users match these filters.'
                : 'No users yet. Add a user from their SAAR, or run Sync to read the evidence folders.'}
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
  );
}
