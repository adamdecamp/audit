'use client';

import { useState } from 'react';
import type { SystemRecord, UserRecord } from '../domain/tracker-models.ts';
import type { NotificationIssue } from '../application/notification-utils.ts';
import { individualOutstandingDrafts } from '../application/outstanding-requirements.ts';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * One Outlook draft per user listing every requirement they still owe, prepared one at a time.
 * Each draft goes through the same path as the User Record's own email: audited, recorded in the
 * User Record history, and attached to any templates the requirements need. Nothing is sent.
 */
export function IndividualOutstandingEmails({
  systems,
  users,
  organization,
  disabled,
  onDraft
}: {
  /** The information systems in scope; each user is drafted under their own system's rules. */
  systems: readonly SystemRecord[];
  users: UserRecord[];
  organization: string;
  disabled: boolean;
  onDraft: (user: UserRecord, issues: NotificationIssue[]) => Promise<string>;
}) {
  const [busy, setBusy] = useState(''),
    [prepared, setPrepared] = useState<string[]>([]),
    [status, setStatus] = useState(''),
    drafts = systems.map(system => individualOutstandingDrafts(system, users, organization)),
    byName = (a: { user: UserRecord }, b: { user: UserRecord }) =>
      a.user.last.localeCompare(b.user.last) ||
      a.user.first.localeCompare(b.user.first) ||
      a.user.id.localeCompare(b.user.id),
    ready = drafts.flatMap(draft => draft.ready).sort(byName),
    withoutEmail = drafts.flatMap(draft => draft.withoutEmail),
    remaining = ready.filter(entry => !prepared.includes(entry.user.id)),
    nextEntry = remaining[0];
  async function prepare(entry: (typeof ready)[number]) {
    if (busy || disabled) return;
    setBusy(entry.user.id);
    setStatus(`Preparing the draft to ${entry.user.first} ${entry.user.last}…`);
    try {
      setStatus(await onDraft(entry.user, entry.issues));
      setPrepared(current => [...current, entry.user.id]);
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : 'The Outlook draft could not be prepared.'
      );
    } finally {
      setBusy('');
    }
  }
  return (
    <section className="outlook-intake" aria-label="Email Each User All Outstanding Requirements">
      <h3>Email Each User All Outstanding Requirements</h3>
      <p className="hint">
        Prepares one Outlook draft per user listing every requirement that is missing, overdue, or
        due within 30 days, with the forms they need attached. Each draft is audited and noted in
        the User Record. Drafts open one at a time so you can review each one; nothing is sent
        automatically. Requirements under an active exception are left out, and users whose
        organization is emailed as a group are covered by its notice instead.
      </p>
      {ready.length ? (
        <>
          <div className="message-summary" aria-live="polite">
            <strong>
              {plural(remaining.length, 'draft')} to prepare
              {prepared.length ? ` · ${prepared.length} prepared` : ''}
            </strong>
            {withoutEmail.length > 0 && (
              <span>
                {plural(withoutEmail.length, 'user')} without a valid Official Email, not emailed
              </span>
            )}
          </div>
          <div className="message-actions batch-actions">
            <button
              className="primary"
              disabled={!!busy || disabled || !remaining.length}
              onClick={() => {
                if (nextEntry) void prepare(nextEntry);
              }}
            >
              {busy
                ? 'Preparing…'
                : nextEntry
                  ? `Prepare Next Draft: ${nextEntry.user.last}, ${nextEntry.user.first} (${plural(nextEntry.issues.length, 'requirement')})`
                  : 'All Drafts Prepared'}
            </button>
          </div>
          <div className="message-list">
            {ready.map(entry => (
              <article key={`${entry.user.systemId}:${entry.user.id}`}>
                <div>
                  <strong>
                    {entry.user.last}, {entry.user.first}
                  </strong>
                  <small>
                    {entry.user.email} · {entry.user.organization} ·{' '}
                    {entry.issues.map(issue => `${issue.requirement} (${issue.state})`).join(', ')}
                  </small>
                </div>
                <div className="tags">
                  {prepared.includes(entry.user.id) ? (
                    <span>Draft Prepared</span>
                  ) : (
                    <button disabled={!!busy || disabled} onClick={() => void prepare(entry)}>
                      {busy === entry.user.id ? 'Preparing…' : 'Prepare Draft'}
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        </>
      ) : (
        <p className="hint">
          No user {organization === 'all' ? '' : `in ${organization} `}has an outstanding
          requirement to email.
          {withoutEmail.length
            ? ` ${plural(withoutEmail.length, 'user')} with outstanding requirements ${withoutEmail.length === 1 ? 'has' : 'have'} no valid Official Email.`
            : ''}
        </p>
      )}
      {status && (
        <p className="renamer-message" aria-live="polite">
          {status}
        </p>
      )}
    </section>
  );
}
