'use client';
import { useMemo } from 'react';
import type { SystemRecord, UserRecord } from '../domain/tracker-models.ts';
import { registerSystemRequirementPolicies } from '../domain/user-requirements.ts';
import { normalizeAffiliatedOrganizations } from '../lib/affiliated-organization-utils.ts';
import { registerSystemTimeZones } from '../lib/compliance-time-zone.ts';
import { normalizePrivilegedTypes } from '../lib/privileged-type-utils.ts';

/**
 * The system the page shows and what the directory derives from it: the chosen system while it is not archived,
 * otherwise the first one that is not, with its users, organizations, affiliated organizations, and privileged types.
 */
export function useSelectedSystem(systems: SystemRecord[], users: UserRecord[], selected: string) {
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
  return {
    systemsById,
    effectiveSelected,
    system,
    systemUsers,
    orgs,
    affiliatedOrganizations,
    privilegedTypes
  };
}
