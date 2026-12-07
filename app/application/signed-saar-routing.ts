import {
  sortContacts,
  validContactEmail,
  type OrganizationContact
} from '../domain/organization-contacts.ts';
import { disabledSaarFilename, filenameMatchesKind } from '../lib/filename-utils.ts';
import { outlookDraftSubject } from './notification-utils.ts';
import type { SaarFormFields } from '../lib/saar-form-utils.ts';

/**
 * A SAAR is complete once the requester (block 12), the supervisor (block 17), the Information Owner/OPR, who is the
 * program manager (block 21), and the IAO, who is the ISSM or ISSO (block 22), have all signed it. Daily Sync then asks
 * the operator which organization's ISSM, ISSO, or System Administrator receives it.
 */
export const completedSaarBlocks = [12, 17, 21, 22] as const;
export type CompletedSaarBlock = (typeof completedSaarBlocks)[number];

/** Words that name each block's signer, for forms whose signature fields carry a role instead of a block number. */
const blockWords: Record<CompletedSaarBlock, RegExp> = {
  12: /\b(?:USER|REQUESTER|REQUESTOR)\b/,
  17: /\bSUPERVISOR\b/,
  21: /\b(?:INFORMATION OWNER|OPR|PROGRAM MANAGER)\b/,
  22: /\b(?:IAO|ISSM|ISSO|INFORMATION ASSURANCE OFFICER)\b/
};

/** form1[0].#subform[0].Signature17[0] reads as SIGNATURE 17, and SupervisorSignature as SUPERVISOR SIGNATURE: the last name part, without its index, split into words. */
function signatureWords(name: string) {
  const leaf = (name.split('.').pop() ?? '').replace(/\[\d+\]$/, '');
  return leaf
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toUpperCase()
    .replace(/([A-Z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Z])/g, '$1 $2')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

/** The block a signed signature field belongs to, by its block number or, failing that, by its signer's role. */
export function completedSaarBlockOf(fieldName: string): CompletedSaarBlock | undefined {
  const words = signatureWords(fieldName),
    numbers: string[] = words.match(/\b\d{1,2}\b/g) ?? [];
  const numbered = completedSaarBlocks.filter(block => numbers.includes(String(block)));
  if (numbered.length === 1) return numbered[0];
  if (numbered.length > 1) return;
  // A field with another block number (for example 18, a second approver) is not one of these four.
  if (numbers.length) return;
  const named = completedSaarBlocks.filter(block => blockWords[block].test(words));
  return named.length === 1 ? named[0] : undefined;
}

/** The four blocks that hold a completed digital signature in this SAAR. */
export function signedSaarBlocks(signedFieldNames: readonly string[] = []): CompletedSaarBlock[] {
  const signed = new Set(
    signedFieldNames
      .map(completedSaarBlockOf)
      .filter((block): block is CompletedSaarBlock => block !== undefined)
  );
  return completedSaarBlocks.filter(block => signed.has(block));
}

/** True when blocks 12, 17, 21, and 22 are all digitally signed. */
export function saarFullySigned(fields: Pick<SaarFormFields, 'signedFieldNames'> | undefined) {
  return (
    !!fields && signedSaarBlocks(fields.signedFieldNames).length === completedSaarBlocks.length
  );
}

/** A completed SAAR this Sync found, ready to be emailed. `sha256` is the stored file's checksum at the scan. */
export type CompletedSaar = {
  id: string;
  path: string;
  filename: string;
  organization: string;
  sha256: string;
};

/**
 * The completed SAARs among the files this Sync checked. Unchanged files were checked by an earlier Sync, and a
 * disabled SAAR closes an account rather than granting one, so neither is offered.
 */
export function completedSaarsInScan<
  Item extends { path: string; filename: string; unchanged?: boolean; encryptedPdf?: boolean }
>(
  evidence: readonly Item[],
  digestOf: (item: Item) => { containerSha256: string; saarFields?: SaarFormFields } | undefined,
  organizationOf: (item: Item) => string
): CompletedSaar[] {
  const found: CompletedSaar[] = [];
  for (const item of evidence) {
    if (
      item.unchanged ||
      item.encryptedPdf ||
      !filenameMatchesKind(item.filename, 'SAAR') ||
      disabledSaarFilename(item.filename)
    )
      continue;
    const digest = digestOf(item);
    if (
      !digest ||
      !saarFullySigned(digest.saarFields) ||
      !/^[a-f0-9]{64}$/i.test(digest.containerSha256)
    )
      continue;
    found.push({
      id: item.path,
      path: item.path,
      filename: item.filename,
      organization: organizationOf(item),
      sha256: digest.containerSha256.toLowerCase()
    });
  }
  return found.sort((left, right) => left.filename.localeCompare(right.filename));
}

/** The positions a completed SAAR can be sent to. */
export const completedSaarPositions = ['ISSM', 'ISSO', 'System Administrator'] as const;
export type CompletedSaarRecipient = {
  contactId: string;
  organization: string;
  position: string;
  name: string;
  email: string;
  label: string;
};

/** Each ISSM, ISSO, and System Administrator with an email address, in the usual contact order. */
export function completedSaarRecipients(
  contacts: readonly OrganizationContact[]
): CompletedSaarRecipient[] {
  const positions = new Set<string>(completedSaarPositions.map(position => position.toUpperCase()));
  return sortContacts(
    contacts.filter(contact => positions.has(contact.position.toUpperCase()))
  ).flatMap(contact => {
    const email = contact.methods
      .find(method => method.type === 'Email' && validContactEmail(method.value.trim()))
      ?.value.trim()
      .toLowerCase();
    return email
      ? [
          {
            contactId: contact.id,
            organization: contact.organization,
            position: contact.position,
            name: contact.name,
            email,
            label: `${contact.position} — ${contact.name} (${email})`
          }
        ]
      : [];
  });
}

/** The organizations that have someone to send a completed SAAR to. */
export function completedSaarOrganizations(contacts: readonly OrganizationContact[]) {
  const seen = new Map<string, string>();
  for (const recipient of completedSaarRecipients(contacts))
    if (!seen.has(recipient.organization.toUpperCase()))
      seen.set(recipient.organization.toUpperCase(), recipient.organization);
  return [...seen.values()].sort((left, right) => left.localeCompare(right));
}

/** The organization to preselect: the SAAR's own, when it has someone to send to. */
export function defaultCompletedSaarOrganization(
  saar: CompletedSaar,
  organizations: readonly string[]
) {
  return (
    organizations.find(
      organization => organization.toUpperCase() === saar.organization.toUpperCase()
    ) ?? ''
  );
}

/** Recipients in one organization. */
export function completedSaarRecipientsIn(
  contacts: readonly OrganizationContact[],
  organization: string
) {
  return completedSaarRecipients(contacts).filter(
    recipient => recipient.organization.toUpperCase() === organization.toUpperCase()
  );
}

/** Subject and message for one completed SAAR. */
export function completedSaarEmail(
  systemName: string,
  saar: CompletedSaar,
  recipient: CompletedSaarRecipient
) {
  return {
    subject: outlookDraftSubject(
      'Action Required',
      systemName,
      'Completed SAAR',
      saar.filename.replace(/\.(?:pdf\.zip|pdf|zip)$/i, '')
    ).slice(0, 200),
    body: `${recipient.name},\n\nAttached is a completed SAAR for ${systemName}. The requester, supervisor, program manager, and ISSM/ISSO signatures (blocks 12, 17, 21, and 22) are complete.\n\nPlease process the account request and return the SAAR with Part IV completed.\n\nFor security, this message will never ask you to provide a password or other login credentials by email.`
  };
}

/** The audit line written before the draft opens. Contact details other than the address sent to are not logged. */
export function completedSaarAuditAction(saar: CompletedSaar, recipient: CompletedSaarRecipient) {
  return `PREPARE COMPLETED SAAR EMAIL: file ${saar.path}; sha256 ${saar.sha256}; organization ${recipient.organization}; recipient ${recipient.position} ${recipient.email}`;
}

/** Strict decoder for the completed SAARs of a saved review; an older review without them has none. */
export function decodeCompletedSaars(value: unknown): CompletedSaar[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 5000) return;
  const items: CompletedSaar[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const raw = item as Record<string, unknown>,
      text = (field: unknown, max: number): field is string =>
        typeof field === 'string' &&
        field.length > 0 &&
        field.length <= max &&
        !/[\r\n\u0000]/.test(field);
    if (
      !text(raw.id, 2000) ||
      !text(raw.path, 2000) ||
      !text(raw.filename, 400) ||
      typeof raw.organization !== 'string' ||
      raw.organization.length > 200 ||
      !text(raw.sha256, 64) ||
      !/^[a-f0-9]{64}$/.test(raw.sha256)
    )
      return;
    items.push({
      id: raw.id,
      path: raw.path,
      filename: raw.filename,
      organization: raw.organization,
      sha256: raw.sha256
    });
  }
  return items;
}
