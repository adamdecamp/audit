import { filteredDirectoryCsvRows } from '../application/csv-utils.ts';
import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import { calendarDateIn, complianceTimeZoneFor } from '../lib/compliance-time-zone.ts';
import { notify } from '../lib/notifications.ts';
import { type DirectoryFilterInput } from './directory-view.ts';
import { appendAudit } from './storage-session.ts';
import { safeFilePart, warnAuditFailure } from './system-storage.ts';

/** The User Directory filters a CSV export names in its filename and audit entry. */
export type DirectoryExportFilters = Pick<
  DirectoryFilterInput,
  | 'accountFilter'
  | 'affiliationFilter'
  | 'artifactFilter'
  | 'emailFilter'
  | 'orgFilter'
  | 'privTypeFilter'
  | 'query'
  | 'roleFilter'
  | 'saarFilter'
  | 'statusFilter'
>;

/** Downloads the users the User Directory lists as a CSV, one per row, and records the export in the audit log. */
export function exportFilteredDirectoryCsv(
  system: SystemRecord | undefined,
  visible: UserRecord[],
  filters: DirectoryExportFilters
) {
  if (!system) return;
  const {
    accountFilter,
    affiliationFilter,
    artifactFilter,
    emailFilter,
    orgFilter,
    privTypeFilter,
    query,
    roleFilter,
    saarFilter,
    statusFilter
  } = filters;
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
