import type { Dispatch, SetStateAction } from 'react';
import { ComplianceBadge } from './ComplianceBadge.tsx';
import { DirectoryHeader } from './DirectoryHeader.tsx';
import { DirectoryPagination, Status } from './TrackerViewParts.tsx';
import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import { calendarDateLabel } from '../lib/compliance-time-zone.ts';
import {
  daysOverdueFor,
  daysUntilDueFor,
  exceptionFor,
  statusFor
} from '../application/user-status-utils.ts';
import {
  dueSoonLabelFor,
  evidenceKindsFor,
  kindLabelsFor,
  requirementAppliesToUser,
  roleLabelFor
} from '../domain/user-requirements.ts';

export type UserDirectoryProps = {
  accountFilter: string;
  affiliatedOrganizations: string[];
  affiliationFilter: string;
  artifactFilter: string;
  canWrite: boolean;
  changeDirectoryPageSize: (value: number) => void;
  chooseColumns: (kinds: string[]) => void;
  complianceFilter: string;
  directoryAsOf: Date;
  directoryPage: {
    items: UserRecord[];
    page: number;
    pageCount: number;
    start: number;
    end: number;
    total: number;
  };
  directoryRowsPerPage: number;
  effectiveSelected: string;
  emailFilter: string;
  exportDirectoryCsv: () => void;
  openUser: (u: UserRecord) => void;
  orgFilter: string;
  orgs: string[];
  privTypeFilter: string;
  privilegedTypes: string[];
  query: string;
  resetFilters: () => void;
  roleFilter: string;
  saarFilter: string;
  setAccountFilter: Dispatch<SetStateAction<string>>;
  setAffiliationFilter: Dispatch<SetStateAction<string>>;
  setArtifactFilter: Dispatch<SetStateAction<string>>;
  setComplianceFilter: Dispatch<SetStateAction<string>>;
  setDirectoryPageIndex: Dispatch<SetStateAction<number>>;
  setEmailFilter: Dispatch<SetStateAction<string>>;
  setModal: (modal: 'add' | 'contacts' | 'share') => void;
  setOrgFilter: Dispatch<SetStateAction<string>>;
  setPrivTypeFilter: Dispatch<SetStateAction<string>>;
  setQuery: Dispatch<SetStateAction<string>>;
  setRoleFilter: Dispatch<SetStateAction<string>>;
  setSaarFilter: Dispatch<SetStateAction<string>>;
  setStatusFilter: Dispatch<SetStateAction<string>>;
  shownColumnKinds: string[];
  shownColumns: (readonly [string, string])[];
  statusFilter: string;
  system: SystemRecord | undefined;
  systemColumns: (readonly [string, string])[];
  systemUsers: UserRecord[];
  visible: UserRecord[];
};

/** The User Directory: its search and filters, column choices, the user table, and its pagination. */
export function UserDirectory({
  accountFilter,
  affiliatedOrganizations,
  affiliationFilter,
  artifactFilter,
  canWrite,
  changeDirectoryPageSize,
  chooseColumns,
  complianceFilter,
  directoryAsOf,
  directoryPage,
  directoryRowsPerPage,
  effectiveSelected,
  emailFilter,
  exportDirectoryCsv,
  openUser,
  orgFilter,
  orgs,
  privTypeFilter,
  privilegedTypes,
  query,
  resetFilters,
  roleFilter,
  saarFilter,
  setAccountFilter,
  setAffiliationFilter,
  setArtifactFilter,
  setComplianceFilter,
  setDirectoryPageIndex,
  setEmailFilter,
  setModal,
  setOrgFilter,
  setPrivTypeFilter,
  setQuery,
  setRoleFilter,
  setSaarFilter,
  setStatusFilter,
  shownColumnKinds,
  shownColumns,
  statusFilter,
  system,
  systemColumns,
  systemUsers,
  visible
}: UserDirectoryProps) {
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
                          status === 'Overdue' ? daysOverdueFor(u, kind, directoryAsOf) : undefined
                        }
                        dueDays={
                          status === 'Current' ? daysUntilDueFor(u, kind, directoryAsOf) : undefined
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
  );
}
