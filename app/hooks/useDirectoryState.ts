'use client';
import { useMemo, useState } from 'react';
import { complianceFilterAll } from '../application/user-compliance.ts';
import {
  defaultDirectoryPageSize,
  directoryPageSize,
  paginateItems
} from '../lib/pagination-utils.ts';
import {
  availableDirectoryFilters,
  filterDirectoryUsers,
  directorySystemColumns,
  shownDirectoryColumns
} from '../services/directory-view.ts';

// The User Directory's filter, paging and column choices and the view derived from them, moved out of app/page.tsx.
// The page calls useDirectoryState where its other state is declared, so its saved-preferences effects can load and
// save these choices, and useDirectoryView once the selected system's users are known.

export const directoryColumns = [
  ['SAAR', 'SAAR'],
  ['DoD Cyber', 'DoD Cyber Cert'],
  ['User Agreement', 'User Agreement'],
  ['8140 Memo', '8140 Cert Memo'],
  ['PRIV Training', 'Privileged User Training Cert'],
  ['DTA Training', 'DTA Training']
] as const;

/** The User Directory's filter, paging and column choices, and resetting the filters. */
export function useDirectoryState() {
  const [query, setQuery] = useState(''),
    [accountFilter, setAccountFilter] = useState('Active users'),
    [roleFilter, setRoleFilter] = useState('All roles'),
    [privTypeFilterChoice, setPrivTypeFilter] = useState('All privileged user types'),
    [orgFilterChoice, setOrgFilter] = useState('All organizations'),
    [affiliationFilterChoice, setAffiliationFilter] = useState('All affiliated organizations'),
    [statusFilter, setStatusFilter] = useState('All statuses'),
    [complianceFilter, setComplianceFilter] = useState<string>(complianceFilterAll),
    [artifactFilterChoice, setArtifactFilter] = useState('All artifacts'),
    [directoryPageIndex, setDirectoryPageIndex] = useState(0),
    [directoryRowsPerPage, setDirectoryRowsPerPage] = useState(defaultDirectoryPageSize),
    [visibleColumnKinds, setVisibleColumnKinds] = useState<string[]>(
      directoryColumns.map(([, kind]) => kind)
    );
  const [emailFilter, setEmailFilter] = useState('All email statuses'),
    [saarFilter, setSaarFilter] = useState('All SAAR statuses');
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
  return {
    query,
    setQuery,
    accountFilter,
    setAccountFilter,
    roleFilter,
    setRoleFilter,
    privTypeFilterChoice,
    setPrivTypeFilter,
    orgFilterChoice,
    setOrgFilter,
    affiliationFilterChoice,
    setAffiliationFilter,
    statusFilter,
    setStatusFilter,
    complianceFilter,
    setComplianceFilter,
    artifactFilterChoice,
    setArtifactFilter,
    directoryPageIndex,
    setDirectoryPageIndex,
    directoryRowsPerPage,
    setDirectoryRowsPerPage,
    visibleColumnKinds,
    setVisibleColumnKinds,
    emailFilter,
    setEmailFilter,
    saarFilter,
    setSaarFilter,
    resetFilters
  };
}

/** What useDirectoryView reads besides the directory's own state. */
type DirectoryViewInput = Pick<
  Parameters<typeof filterDirectoryUsers>[0],
  'users' | 'systemsById' | 'effectiveSelected'
> &
  Pick<
    Parameters<typeof availableDirectoryFilters>[0],
    'orgs' | 'affiliatedOrganizations' | 'privilegedTypes'
  >;

/** The users the User Directory lists, the filters that apply, and the columns and page it shows. */
export function useDirectoryView(
  state: ReturnType<typeof useDirectoryState>,
  {
    users,
    systemsById,
    effectiveSelected,
    orgs,
    affiliatedOrganizations,
    privilegedTypes
  }: DirectoryViewInput
) {
  const {
    query,
    setQuery,
    accountFilter,
    setAccountFilter,
    roleFilter,
    setRoleFilter,
    privTypeFilterChoice,
    setPrivTypeFilter,
    orgFilterChoice,
    setOrgFilter,
    affiliationFilterChoice,
    setAffiliationFilter,
    statusFilter,
    setStatusFilter,
    complianceFilter,
    setComplianceFilter,
    artifactFilterChoice,
    setArtifactFilter,
    directoryPageIndex,
    setDirectoryPageIndex,
    directoryRowsPerPage,
    visibleColumnKinds,
    setVisibleColumnKinds,
    emailFilter,
    setEmailFilter,
    saarFilter,
    setSaarFilter,
    resetFilters
  } = state;
  const { orgFilter, affiliationFilter, privTypeFilter, artifactFilter } =
    availableDirectoryFilters({
      orgFilterChoice,
      affiliationFilterChoice,
      privTypeFilterChoice,
      artifactFilterChoice,
      orgs,
      affiliatedOrganizations,
      privilegedTypes,
      effectiveSelected
    });
  const visible = useMemo(
    () =>
      filterDirectoryUsers({
        accountFilter,
        affiliationFilter,
        artifactFilter,
        complianceFilter,
        effectiveSelected,
        emailFilter,
        orgFilter,
        privTypeFilter,
        query,
        roleFilter,
        saarFilter,
        statusFilter,
        systemsById,
        users
      }),
    [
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
    ]
  );
  // A system's custom evidence types get their own columns. They show unless hidden here, so they never load hidden from saved preferences.
  const customColumns = useMemo(
      () =>
        (systemsById.get(effectiveSelected)?.requirementPolicy?.customTypes ?? []).map(
          type => [type.name, type.name] as const
        ),
      [effectiveSelected, systemsById]
    ),
    [hiddenCustomColumns, setHiddenCustomColumns] = useState<string[]>([]);
  const systemColumns = useMemo(
      () =>
        directorySystemColumns({ customColumns, directoryColumns, effectiveSelected, systemsById }),
      [customColumns, effectiveSelected, systemsById]
    ),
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
  const shownColumns = useMemo(
    () => shownDirectoryColumns({ shownColumnKinds, systemColumns, visible }),
    [visible, systemColumns, shownColumnKinds]
  );
  const directoryPage = useMemo(
    () => paginateItems(visible, directoryPageIndex, directoryPageSize(directoryRowsPerPage)),
    [visible, directoryPageIndex, directoryRowsPerPage]
  );
  // The props UserDirectory takes from the directory's state and view.
  const directoryProps = {
    accountFilter,
    affiliationFilter,
    artifactFilter,
    chooseColumns,
    complianceFilter,
    directoryPage,
    directoryRowsPerPage,
    emailFilter,
    orgFilter,
    privTypeFilter,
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
    setOrgFilter,
    setPrivTypeFilter,
    setQuery,
    setRoleFilter,
    setSaarFilter,
    setStatusFilter,
    shownColumnKinds,
    shownColumns,
    statusFilter,
    systemColumns,
    visible
  };
  return { orgFilter, affiliationFilter, privTypeFilter, artifactFilter, visible, directoryProps };
}
