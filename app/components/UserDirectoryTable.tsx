import { memo } from 'react';
import {
  daysOverdueFor,
  daysUntilDueFor,
  dueDateFor,
  exceptionFor,
  statusFor
} from '../application/user-status-utils.ts';
import type { UserRecord } from '../domain/tracker-models.ts';
import { requirementAppliesToUser, roleLabelFor } from '../domain/user-requirements.ts';
import { calendarDateLabel } from '../lib/compliance-time-zone.ts';
import { ComplianceBadge } from './ComplianceBadge.tsx';
import { Status } from './TrackerViewParts.tsx';

type DirectoryColumns = ReadonlyArray<readonly [string, string]>;

/** The User Directory table: one row per user on the current page, with a column per shown evidence type. */
export function UserDirectoryTable({
  users,
  shownColumns,
  showPrivilegedType,
  directoryAsOfMinute,
  onOpenUser
}: {
  users: UserRecord[];
  shownColumns: DirectoryColumns;
  showPrivilegedType: boolean;
  /** The whole minute the statuses are evaluated at. */
  directoryAsOfMinute: number;
  onOpenUser: (user: UserRecord) => void;
}) {
  return (
    <table className={shownColumns.length > 3 ? 'wide-directory' : ''}>
      <thead>
        <tr>
          <th>User</th>
          <th className="col-facts">Account Status</th>
          <th>Compliance</th>
          <th className="col-facts">Organization</th>
          <th className="col-facts">Role</th>
          {showPrivilegedType && <th className="col-facts">Privileged User Type</th>}
          {shownColumns.map(([label, kind]) => (
            <th key={kind}>{label}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {users.map(u => (
          <DirectoryRow
            key={u.id}
            user={u}
            columns={shownColumns}
            showPrivilegedType={showPrivilegedType}
            asOfMinute={directoryAsOfMinute}
            onOpenUser={onOpenUser}
          />
        ))}
      </tbody>
    </table>
  );
}

/**
 * One User Directory row. It is memoized so a page update (processing progress, a modal, a busy flag) does not
 * recompute every shown user's statuses: a row re-renders only when its user record, the shown columns, the
 * privileged-type column or the minute it is evaluated at changes. The minute is passed as a number so the
 * comparison is by value; statuses only change by calendar day, so a minute is never stale for long.
 */
const DirectoryRow = memo(function DirectoryRow({
  user: u,
  columns,
  showPrivilegedType,
  asOfMinute,
  onOpenUser
}: {
  user: UserRecord;
  columns: DirectoryColumns;
  showPrivilegedType: boolean;
  asOfMinute: number;
  onOpenUser: (user: UserRecord) => void;
}) {
  const asOf = new Date(asOfMinute * 60_000);
  return (
    <tr>
      <td>
        <button className="user-link" onClick={() => onOpenUser(u)}>
          {u.last}, {u.first} {u.middle}
        </button>
        <small>
          {u.email || (
            <span className="status missing">Official Email Missing · Manual Entry Required</span>
          )}
        </small>
        {/* In a narrow window the status, organization and role columns fold into this line. */}
        <small className="row-facts">
          {[
            u.disabled ? 'Disabled' : 'Active',
            u.organization,
            ...u.roles.map(r => roleLabelFor(r, u.systemId)),
            ...u.privilegedTypes
          ]
            .filter(Boolean)
            .join(' · ')}
        </small>
      </td>
      <td className="col-facts">
        <span className={`status ${u.disabled ? 'missing' : 'current'}`}>
          {u.disabled ? 'Disabled' : 'Active'}
        </span>
      </td>
      <td>
        <ComplianceBadge user={u} asOf={asOf} />
      </td>
      <td className="col-facts">{u.organization}</td>
      <td className="col-facts">
        <div className="tags">
          {u.roles.map(r => (
            <span key={r}>{roleLabelFor(r, u.systemId)}</span>
          ))}
        </div>
      </td>
      {showPrivilegedType && (
        <td className="col-facts">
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
      {columns.map(([, kind]) => {
        if (!requirementAppliesToUser(u, kind))
          return (
            <td key={kind}>
              <span className="status not-applicable">N/A</span>
            </td>
          );
        const status = statusFor(u, kind, asOf),
          due = dueDateFor(u, kind, asOf),
          exception = u.disabled ? undefined : exceptionFor(u, kind, asOf);
        return (
          <td key={kind}>
            <Status
              kind={kind}
              value={status}
              days={status === 'Overdue' ? daysOverdueFor(u, kind, asOf) : undefined}
              dueDays={status === 'Current' ? daysUntilDueFor(u, kind, asOf) : undefined}
            />
            {status === 'Current' && due && (
              <small className="status-date">
                Due {due.toLocaleDateString(undefined, { timeZone: 'UTC' })}
              </small>
            )}
            {exception && (
              <small className="exception-note">
                Exception through {calendarDateLabel(exception.expiresOn)}
              </small>
            )}
          </td>
        );
      })}
    </tr>
  );
});
