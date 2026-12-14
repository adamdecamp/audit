import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import { directoryStatusFor, requiredKinds, statusFor } from '../application/user-status-utils.ts';
import { kindLabelUnder } from '../domain/requirement-policy.ts';
import { matchesComplianceFilter } from '../application/user-compliance.ts';
import { privilegedTypeMatches } from '../lib/privileged-type-utils.ts';
import { evidenceKindsFor, requirementAppliesToUser } from '../domain/user-requirements.ts';
import { userMatchesDirectoryQuery } from '../lib/affiliated-organization-utils.ts';
import { validEmail } from './page-helpers.ts';

// The User Directory's derived view: which users it lists and which evidence columns it shows. The page memoizes each one with its dependency list.

/** What filterDirectoryUsers uses from the page. */
export type DirectoryFilterInput = {
  accountFilter: string;
  affiliationFilter: string;
  artifactFilter: string;
  complianceFilter: string;
  effectiveSelected: string;
  emailFilter: string;
  orgFilter: string;
  privTypeFilter: string;
  query: string;
  roleFilter: string;
  saarFilter: string;
  statusFilter: string;
  systemsById: Map<string, SystemRecord>;
  users: UserRecord[];
};

/**
 * The selected system's users that pass every Directory filter, the search, and the evidence status filter,
 * judged as of now.
 */
export function filterDirectoryUsers(context: DirectoryFilterInput) {
  const {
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
  } = context;
  const asOf = new Date();
  return (
    users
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
      // Cheap filters first; the status filters below read each remaining user's evidence.
      .filter(u => userMatchesDirectoryQuery(u, query))
      .filter(
        u =>
          saarFilter === 'All SAAR statuses' ||
          (saarFilter === 'SAAR missing'
            ? statusFor(u, 'SAAR', asOf) === 'Missing'
            : statusFor(u, 'SAAR', asOf) !== 'Missing')
      )
      .filter(u => matchesComplianceFilter(u, complianceFilter, asOf))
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
      })
  );
}

/** What directorySystemColumns uses from the page. */
export type DirectorySystemColumnsInput = {
  customColumns: (readonly [string, string])[];
  directoryColumns: readonly (readonly [string, string])[];
  effectiveSelected: string;
  systemsById: Map<string, SystemRecord>;
};

/**
 * The Directory's evidence columns for the selected system: the standard ones under the labels its requirement
 * policy gives them, then its custom evidence types.
 */
export function directorySystemColumns(context: DirectorySystemColumnsInput) {
  const { customColumns, directoryColumns, effectiveSelected, systemsById } = context;
  const policy = systemsById.get(effectiveSelected)?.requirementPolicy;
  return [
    ...directoryColumns.map(
      ([label, kind]) =>
        [
          policy && kindLabelUnder(policy, kind) !== kind ? kindLabelUnder(policy, kind) : label,
          kind
        ] as const
    ),
    ...customColumns
  ];
}

/** What shownDirectoryColumns uses from the page. */
export type ShownDirectoryColumnsInput = {
  shownColumnKinds: string[];
  systemColumns: (readonly [string, string])[];
  visible: UserRecord[];
};

/** The columns that apply to at least one listed user (all of them when nobody is listed). */
export function applicableDirectoryColumns<Column extends readonly [string, string]>(
  columns: readonly Column[],
  visible: readonly UserRecord[]
) {
  return visible.length
    ? columns.filter(([, kind]) => visible.some(u => requirementAppliesToUser(u, kind)))
    : [...columns];
}

/**
 * The chosen columns, without those that apply to none of the listed users.
 */
export function shownDirectoryColumns(context: ShownDirectoryColumnsInput) {
  const { shownColumnKinds, systemColumns, visible } = context;
  return applicableDirectoryColumns(
    systemColumns.filter(([, kind]) => shownColumnKinds.includes(kind)),
    visible
  );
}

/** The Directory filter choices and the lists the selected system offers. */
export type DirectoryFilterChoices = {
  orgFilterChoice: string;
  affiliationFilterChoice: string;
  privTypeFilterChoice: string;
  artifactFilterChoice: string;
  orgs: string[];
  affiliatedOrganizations: string[];
  privilegedTypes: string[];
  effectiveSelected: string;
};

/**
 * Filters are remembered across systems; one the selected system does not offer (another system's organization or
 * evidence type) counts as "All" here, so the Directory never empties under a filter its lists cannot show.
 */
export function availableDirectoryFilters(choices: DirectoryFilterChoices) {
  const {
    orgFilterChoice,
    affiliationFilterChoice,
    privTypeFilterChoice,
    artifactFilterChoice,
    orgs,
    affiliatedOrganizations,
    privilegedTypes,
    effectiveSelected
  } = choices;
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
  return { orgFilter, affiliationFilter, privTypeFilter, artifactFilter };
}
