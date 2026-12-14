export type SessionChangeSummary = {
  state: 'checking' | 'clean' | 'pending' | 'committing' | 'attention' | 'unavailable';
  databaseChangePending?: boolean;
  pendingEvidenceCount?: number;
  interruptedRecovery?: boolean;
  lastCommittedAt?: string;
  message?: string;
};

export function SessionChangeIndicator({ summary }: { summary: SessionChangeSummary }) {
  // With nothing to report (Read-Only Access, or no folder mapped yet) the line is left out rather than saying so.
  if (summary.state === 'unavailable' && !summary.message) return null;
  const label =
    summary.state === 'clean'
      ? 'No Local Changes'
      : summary.state === 'pending'
        ? 'Changes Pending Commit'
        : summary.state === 'committing'
          ? 'Commit in Progress'
          : summary.state === 'attention'
            ? 'Commit Recovery Needed'
            : summary.state === 'checking'
              ? 'Checking Local Changes'
              : 'Commit Status Unavailable';
  const detail =
    summary.message ??
    (summary.state === 'pending'
      ? `${summary.databaseChangePending ? 'Records changed' : 'Records unchanged'} · ${summary.pendingEvidenceCount ?? 0} evidence file${summary.pendingEvidenceCount === 1 ? '' : 's'} waiting. Commit Session publishes them.`
      : summary.state === 'clean' && summary.lastCommittedAt
        ? `Committed ${new Date(summary.lastCommittedAt).toLocaleString()}`
        : 'Changes you make are kept here until you commit them.');
  return (
    <div className={`session-change-indicator ${summary.state}`} role="status">
      <span />
      <div>
        <strong>{label}</strong>
        <small>{detail}</small>
      </div>
    </div>
  );
}
