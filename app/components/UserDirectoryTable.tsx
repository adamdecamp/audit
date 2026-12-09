import {
  daysOverdueFor,
  daysUntilDueFor,
  exceptionFor,
  statusFor
} from '../application/user-status-utils.ts';
import type { UserRecord } from '../domain/tracker-models.ts';
import { requirementAppliesToUser, roleLabelFor } from '../domain/user-requirements.ts';
import { calendarDateLabel } from '../lib/compliance-time-zone.ts';
import { ComplianceBadge } from './ComplianceBadge.tsx';
import { Status } from './TrackerViewParts.tsx';

/** The User Directory table: one row per user on the current page, with a column per shown evidence type. */
export function UserDirectoryTable({
  users,
  shownColumns,
  showPrivilegedType,
  directoryAsOf,
  onOpenUser
}: {
  users: UserRecord[];
  shownColumns: ReadonlyArray<readonly [string, string]>;
  showPrivilegedType: boolean;
  directoryAsOf: Date;
  onOpenUser: (user: UserRecord) => void;
}) {
  return (
    <table className={shownColumns.length > 3 ? 'wide-directory' : ''}>
      <thead>
        <tr>
          <th>User</th>
          <th>Account Status</th>
          <th>Compliance</th>
          <th>Organization</th>
          <th>Role</th>
          {showPrivilegedType && <th>Privileged User Type</th>}
          {shownColumns.map(([label, kind]) => (
            <th key={kind}>{label}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {users.map(u => (
          <tr key={u.id}>
            <td>
              <button className="user-link" onClick={() => onOpenUser(u)}>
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
            {showPrivilegedType && (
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
                    days={status === 'Overdue' ? daysOverdueFor(u, kind, directoryAsOf) : undefined}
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
  );
}
