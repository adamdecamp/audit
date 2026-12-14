'use client';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { complianceFilterAll } from '../application/user-compliance.ts';
import {
  defaultDirectoryPageSize,
  directoryPageSize,
  paginateItems
} from '../lib/pagination-utils.ts';
import {
  availableDirectoryFilters,
  directorySystemColumns,
  filterDirectoryUsers,
  shownDirectoryColumns,
  applicableDirectoryColumns
} from '../services/directory-view.ts';

// The User Directory's filter, paging and column choices and the view derived from them, moved out of app/page.tsx.
// The page calls useDirectoryState where its other state is declared, so its hydration effect can load the saved
// choices, and useDirectoryView once the selected system's users are known.

export const directoryColumns = [
  ['SAAR', 'SAAR'],
  ['DoD Cyber', 'DoD Cyber Cert'],
  ['User Agreement', 'User Agreement'],
  ['8140 Memo', '8140 Cert Memo'],
  ['PRIV Training', 'Privileged User Training Cert'],
  ['DTA Training', 'DTA Training']
] as const;
const directoryPreferencesKey = 'audit-directory-preferences-v1';

/**
 * The User Directory's filter, paging and column choices, resetting them, and keeping them as saved preferences once
 * the page has hydrated.
 */
export function useDirectoryState(hydrated: boolean) {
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
    ),
    [hiddenCustomColumns, setHiddenCustomColumns] = useState<string[]>([]);
  const [emailFilter, setEmailFilter] = useState('All email statuses'),
    [saarFilter, setSaarFilter] = useState('All SAAR statuses');
  const preferencesLoaded = useRef(false);
  /** Applies the saved Directory choices; the page calls it from its hydration effect, before it marks itself hydrated. */
  const restoreDirectoryPreferences = useCallback(() => {
    try {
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
    preferencesLoaded.current = true;
  }, []);
  useEffect(() => {
    if (!hydrated || !preferencesLoaded.current) return;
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
    visibleColumnKinds,
    setVisibleColumnKinds,
    hiddenCustomColumns,
    setHiddenCustomColumns,
    emailFilter,
    setEmailFilter,
    saarFilter,
    setSaarFilter,
    restoreDirectoryPreferences,
    resetFilters,
    showCompliance,
    changeDirectoryPageSize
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
    accountFilter,
    roleFilter,
    privTypeFilterChoice,
    orgFilterChoice,
    affiliationFilterChoice,
    statusFilter,
    complianceFilter,
    artifactFilterChoice,
    directoryPageIndex,
    directoryRowsPerPage,
    visibleColumnKinds,
    setVisibleColumnKinds,
    hiddenCustomColumns,
    setHiddenCustomColumns,
    emailFilter,
    saarFilter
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
  // Typing in the search box stays responsive: the list re-filters once React has time.
  const directoryQuery = useDeferredValue(query);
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
        query: directoryQuery,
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
      directoryQuery,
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
  );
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
  // The column switches offer only columns that can show, so a switch is never on for a column that is not there.
  const columnChoices = useMemo(
    () => applicableDirectoryColumns(systemColumns, visible),
    [systemColumns, visible]
  );
  const shownColumns = useMemo(
    () => shownDirectoryColumns({ shownColumnKinds, systemColumns, visible }),
    [visible, systemColumns, shownColumnKinds]
  );
  const directoryPage = useMemo(
    () => paginateItems(visible, directoryPageIndex, directoryPageSize(directoryRowsPerPage)),
    [visible, directoryPageIndex, directoryRowsPerPage]
  );
  return {
    orgFilter,
    affiliationFilter,
    privTypeFilter,
    artifactFilter,
    visible,
    systemColumns,
    columnChoices,
    shownColumnKinds,
    chooseColumns,
    shownColumns,
    directoryPage
  };
}
