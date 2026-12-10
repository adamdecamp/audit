import { useState, type ComponentProps } from 'react';
import { DirectoryHeader } from '../app/components/DirectoryHeader.tsx';
import { complianceFilterAll } from '../app/application/user-compliance.ts';

// The User Directory header as the page holds it, for tests/directory-header.test.ts: the page keeps every filter
// and resets them all together. `events` records the actions the header asks the page for.

type Props = ComponentProps<typeof DirectoryHeader>;
const defaults = {
  query: '',
  accountFilter: 'Active users',
  emailFilter: 'All email statuses',
  saarFilter: 'All SAAR statuses',
  organizationFilter: 'All organizations',
  affiliationFilter: 'All affiliated organizations',
  roleFilter: 'All roles',
  privilegedTypeFilter: 'All privileged user types',
  artifactFilter: 'All artifacts',
  statusFilter: 'All statuses',
  complianceFilter: complianceFilterAll
};
export type Filters = typeof defaults;
const columns = [
  ['SAAR', 'SAAR'],
  ['Cyber', 'DoD Cyber Cert'],
  ['Agreement', 'User Agreement']
] as const;

export function DirectoryPage(props: {
  events: string[];
  onFilters?: (filters: Filters) => void;
  header?: Partial<Props>;
}) {
  const [filters, setFilters] = useState(defaults),
    [visibleColumnKinds, setVisibleColumnKinds] = useState<string[]>(['SAAR', 'DoD Cyber Cert']);
  props.onFilters?.(filters);
  const setter = (key: keyof Filters) => (value: string | ((current: string) => string)) =>
    setFilters(current => ({
      ...current,
      [key]: typeof value === 'function' ? value(current[key]) : value
    }));
  const record = (name: string) => () => void props.events.push(name);
  return (
    <DirectoryHeader
      title="Atlas"
      canWrite
      hasSystem
      hasUsers
      hasVisibleUsers
      {...filters}
      organizations={['AF', 'LM']}
      affiliatedOrganizations={['Contractor A']}
      privilegedTypes={['DBA', 'SA']}
      artifactKinds={['SAAR', 'DoD Cyber Cert', 'User Agreement']}
      dueSoonLabel="Due Within 30 Days"
      directoryColumns={columns}
      visibleColumnKinds={visibleColumnKinds}
      setQuery={setter('query')}
      setAccountFilter={setter('accountFilter')}
      setEmailFilter={setter('emailFilter')}
      setSaarFilter={setter('saarFilter')}
      setOrganizationFilter={setter('organizationFilter')}
      setAffiliationFilter={setter('affiliationFilter')}
      setRoleFilter={setter('roleFilter')}
      setPrivilegedTypeFilter={setter('privilegedTypeFilter')}
      setArtifactFilter={setter('artifactFilter')}
      setStatusFilter={setter('statusFilter')}
      setComplianceFilter={setter('complianceFilter')}
      setVisibleColumnKinds={setVisibleColumnKinds}
      onFiltersChanged={record('filters changed')}
      onReset={() => {
        props.events.push('reset');
        setFilters(defaults);
      }}
      onSnapshot={record('share')}
      onContacts={record('contacts')}
      onExport={record('export')}
      onAdd={record('add')}
      {...props.header}
    />
  );
}
