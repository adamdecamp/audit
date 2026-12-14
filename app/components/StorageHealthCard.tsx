import type { StorageHealth } from '../application/tracker-workflow-types.ts';

const title = (status: StorageHealth['status']) =>
  status === 'healthy'
    ? 'Storage Healthy'
    : status === 'saving'
      ? 'Saving…'
      : status === 'checking'
        ? 'Checking Storage…'
        : status === 'error'
          ? 'Storage Needs Attention'
          : 'Folder Not Mapped';
const when = (value?: string) =>
  value
    ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : undefined;

/**
 * Mapped-folder storage status. An organization snapshot has no storage,
 * backups, or Sync, so it gets one plain explanation instead.
 */
export function StorageHealthCard({
  health,
  snapshot,
  canVerify,
  verifyDisabled,
  onVerify
}: {
  health: StorageHealth;
  snapshot: boolean;
  canVerify: boolean;
  verifyDisabled: boolean;
  onVerify: () => void;
}) {
  if (snapshot)
    return (
      <section className="storage-health snapshot" role="status">
        <div className="health-summary">
          <span className="health-dot" />
          <div>
            <strong>Organization Status File · Read Only</strong>
            <small>
              {health.message} To work with live records, Log Off and map the information system
              folder.
            </small>
          </div>
        </div>
      </section>
    );
  return (
    <section className={`storage-health ${health.status}`}>
      <div className="health-summary">
        <span className="health-dot" />
        <div>
          <strong>{title(health.status)}</strong>
          <small>
            {health.message ??
              (health.status === 'unmapped'
                ? "Map the system's folder to start saving records there."
                : 'Records, checksum and backup are checked on each save.')}
          </small>
        </div>
      </div>
      {/* One plain line of times rather than three labelled columns. */}
      <p className="health-times">
        {[
          health.lastSaved ? `Saved ${when(health.lastSaved)}` : 'Not saved yet',
          health.lastBackup ? `Backed up ${when(health.lastBackup)}` : 'No backup yet',
          health.lastSync ? `Synced ${when(health.lastSync)}` : 'Never synced'
        ].join(' · ')}
      </p>
      {canVerify && (
        <button disabled={verifyDisabled} onClick={onVerify}>
          Verify Storage
        </button>
      )}
    </section>
  );
}
