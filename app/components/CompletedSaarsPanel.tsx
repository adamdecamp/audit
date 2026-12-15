'use client';

import { useState } from 'react';
import type { SystemRecord } from '../domain/tracker-models.ts';
import { whileOutlookDraftBusy } from '../application/organization-report-email.ts';
import {
  completedSaarAuditAction,
  completedSaarEmail,
  completedSaarOrganizations,
  completedSaarRecipientsIn,
  defaultCompletedSaarOrganization,
  type CompletedSaar
} from '../application/signed-saar-routing.ts';
import type { OrganizationServices } from './organization-services.ts';

type Choice = { organization: string; contactId: string };

/**
 * The SAARs this Sync found signed through block 22. For each, the operator chooses the organization and then its
 * ISSM, ISSO, or System Administrator, and A.U.D.I.T. opens an Outlook draft with the SAAR attached for them to send.
 */
export function CompletedSaarsPanel({
  saars,
  system,
  services
}: {
  saars: readonly CompletedSaar[];
  system: SystemRecord;
  services: OrganizationServices;
}) {
  const contacts = system.organizationContacts ?? [],
    organizations = completedSaarOrganizations(contacts);
  const [choices, setChoices] = useState<Record<string, Choice>>({}),
    [busy, setBusy] = useState(''),
    [messages, setMessages] = useState<Record<string, string>>({});
  if (!saars.length) return null;
  const choiceFor = (saar: CompletedSaar): Choice => {
    const chosen = choices[saar.id],
      organization = chosen?.organization ?? defaultCompletedSaarOrganization(saar, organizations),
      recipients = completedSaarRecipientsIn(contacts, organization);
    const contactId =
      chosen && recipients.some(item => item.contactId === chosen.contactId)
        ? chosen.contactId
        : recipients.length === 1
          ? (recipients[0]?.contactId ?? '')
          : '';
    return { organization, contactId };
  };
  const choose = (saar: CompletedSaar, next: Partial<Choice>) =>
    setChoices(current => {
      const base = choiceFor(saar),
        organization = next.organization ?? base.organization;
      return {
        ...current,
        [saar.id]: {
          organization,
          contactId:
            next.organization !== undefined && next.organization !== base.organization
              ? ''
              : (next.contactId ?? base.contactId)
        }
      };
    });
  const say = (saar: CompletedSaar, message: string) =>
    setMessages(current => ({ ...current, [saar.id]: message }));
  async function send(saar: CompletedSaar) {
    const choice = choiceFor(saar),
      recipient = completedSaarRecipientsIn(contacts, choice.organization).find(
        item => item.contactId === choice.contactId
      );
    if (!recipient) {
      say(
        saar,
        'Choose the organization and the ISSM, ISSO, or System Administrator to send this SAAR to.'
      );
      return;
    }
    if (!services.mapped(system.id)) {
      say(
        saar,
        'Map this information system folder before emailing the SAAR so the email can be audited.'
      );
      return;
    }
    setBusy(saar.id);
    say(saar, '');
    try {
      if (!(await services.audit(completedSaarAuditAction(saar, recipient), system.id)))
        throw new Error(
          'The audit record for this email could not be written, so its draft was not opened.'
        );
      const email = completedSaarEmail(system.name, saar, recipient),
        operation = await whileOutlookDraftBusy(() =>
          services.draft(system.id, {
            to: recipient.email,
            subject: email.subject,
            body: email.body,
            evidencePath: saar.path,
            evidenceSha256: saar.sha256,
            auditSystemIds: [system.id]
          })
        );
      if (operation === null)
        throw new Error('Emailing a SAAR requires the A.U.D.I.T. portable application.');
      say(
        saar,
        `An Outlook draft to ${recipient.position} ${recipient.name} with ${saar.filename} attached is opening for review.`
      );
    } catch (error) {
      say(
        saar,
        await services.report(
          'Emailing a completed SAAR failed.',
          error,
          system.id,
          'The SAAR email could not be prepared.'
        )
      );
    } finally {
      setBusy('');
    }
  }
  return (
    <section className="sync-section" aria-labelledby="completed-saars-heading">
      <h3 id="completed-saars-heading">Completed SAARs to Send ({saars.length})</h3>
      <p className="hint">
        These SAARs are signed by the requester, supervisor, program manager, and ISSM/ISSO (blocks
        12, 17, 21, and 22). Choose who receives each one. Outlook opens a draft with the SAAR
        attached for you to review and send.
      </p>
      {!organizations.length && (
        <p className="hint">
          No organization has an ISSM, ISSO, or System Administrator with an email address. Add one
          under Organization Contacts first.
        </p>
      )}
      <ul className="completed-saars">
        {saars.map(saar => {
          const choice = choiceFor(saar),
            recipients = completedSaarRecipientsIn(contacts, choice.organization),
            message = messages[saar.id];
          return (
            <li key={saar.id}>
              <span className="filename">{saar.filename}</span>
              <label>
                Organization
                <select
                  value={choice.organization}
                  disabled={!!busy}
                  onChange={event => choose(saar, { organization: event.target.value })}
                >
                  <option value="">Choose an organization</option>
                  {organizations.map(organization => (
                    <option key={organization} value={organization}>
                      {organization}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Send To
                <select
                  value={choice.contactId}
                  disabled={!!busy || !choice.organization}
                  onChange={event => choose(saar, { contactId: event.target.value })}
                >
                  <option value="">
                    {choice.organization ? 'Choose a contact' : 'Choose an organization first'}
                  </option>
                  {recipients.map(recipient => (
                    <option key={recipient.contactId} value={recipient.contactId}>
                      {recipient.label}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={!!busy || !choice.contactId}
                onClick={() => void send(saar)}
              >
                {busy === saar.id ? 'Preparing…' : 'Open Outlook Draft'}
              </button>
              {message && (
                <p className="renamer-message" role="status">
                  {message}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
