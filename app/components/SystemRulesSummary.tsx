'use client';

import { systemRulesHeadline, systemRulesSummary } from '../application/system-rules-summary.ts';

/**
 * The selected system's own rules, shown on the dashboard: what each user must hold, how often it renews,
 * the Due Soon window, archive retention, and any custom evidence types. A.U.D.I.T. lets every system set these, so
 * an operator can see which rules the numbers are measured against. It sits under the User Directory with the
 * requirement list folded away, since it is reference rather than daily work.
 */
export function SystemRulesSummary({
  systemId,
  systemName,
  canEdit,
  onEdit
}: {
  systemId: string;
  systemName: string;
  canEdit: boolean;
  onEdit: () => void;
}) {
  const summary = systemRulesSummary(systemId);
  return (
    <section className="system-rules" aria-labelledby="system-rules-title">
      <div className="system-rules-head">
        <div>
          <h2 id="system-rules-title">{systemName} Rules</h2>
          <small>{systemRulesHeadline(summary)}</small>
        </div>
        {canEdit && (
          <button type="button" onClick={onEdit}>
            Edit in Manage Systems
          </button>
        )}
      </div>
      <details className="system-rules-detail">
        <summary>Show each requirement</summary>
        <ul className="system-rules-list" aria-label="Required Evidence">
          {summary.requirements.map(rule => (
            <li key={rule.kind}>
              <strong>{rule.label}</strong>
              <span>{rule.who}</span>
              <span>{rule.renewal}</span>
            </li>
          ))}
        </ul>
      </details>
      {summary.customTypes.length > 0 && (
        <p className="system-rules-custom">
          Custom types:{' '}
          {summary.customTypes.map((type, index) => (
            <span key={type.name}>
              {index > 0 ? ', ' : ''}
              {type.name} (<code>{type.code}</code>)
            </span>
          ))}
        </p>
      )}
    </section>
  );
}
