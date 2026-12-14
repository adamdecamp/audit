import { type DashboardStats, issueItemsLabel } from '../application/dashboard-stats.ts';
import { type NotificationState } from '../application/notification-utils.ts';
import { complianceLabels } from '../application/user-compliance.ts';
import type { SystemRecord } from '../domain/tracker-models.ts';
import { dueSoonLabelFor } from '../domain/user-requirements.ts';

/**
 * The dashboard tiles for the selected system. They summarize the whole system, so directory filters never change
 * them; the compliance tiles filter the directory and the issue tiles open the matching notification view.
 */
export function ComplianceStatTiles({
  stats,
  system,
  effectiveSelected,
  showCompliance,
  openMessages
}: {
  stats: DashboardStats;
  system: SystemRecord | undefined;
  effectiveSelected: string;
  showCompliance: (value: string) => void;
  openMessages: (state: NotificationState) => void;
}) {
  // A tile shows its colour only when it counts someone, so a zero reads as quiet rather than as an alarm.
  const tile = (tone: string, count: number) => `stat-card ${tone}${count ? '' : ' zero'}`;
  return (
    <section className="stats">
      <article>
        <span>Active Users</span>
        <strong>{stats.activeUsers}</strong>
        <small>{system ? `In ${system.name}` : 'No System Selected'}</small>
      </article>
      <button
        className={tile('ok', stats.compliantUsers)}
        onClick={() => showCompliance(complianceLabels.compliant)}
      >
        <span>Compliant Users</span>
        <strong>{stats.compliantUsers}</strong>
        <small>All Required Artifacts Current</small>
      </button>
      <button
        className={tile('bad', stats.nonCompliantUsers)}
        onClick={() => showCompliance(complianceLabels.notCompliant)}
      >
        <span>Non-Compliant Users</span>
        <strong>{stats.nonCompliantUsers}</strong>
        <small>One or More Missing or Overdue</small>
      </button>
      <button
        className={tile('due-soon', stats.due.users)}
        onClick={() => openMessages('Due Within 30 Days')}
      >
        <span>Users {dueSoonLabelFor([effectiveSelected])}</span>
        <strong>{stats.due.users}</strong>
        <small>{issueItemsLabel(stats.due, 'due')}</small>
      </button>
      <button
        className={tile('overdue-card', stats.overdue.users)}
        onClick={() => openMessages('Overdue')}
      >
        <span>Users Overdue</span>
        <strong>{stats.overdue.users}</strong>
        <small>{issueItemsLabel(stats.overdue, 'overdue')}</small>
      </button>
      <button className={tile('bad', stats.missing.users)} onClick={() => openMessages('Missing')}>
        <span>Users Missing Items</span>
        <strong>{stats.missing.users}</strong>
        <small>{issueItemsLabel(stats.missing, 'missing')}</small>
      </button>
    </section>
  );
}
