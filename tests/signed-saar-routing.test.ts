import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  completedSaarAuditAction,
  completedSaarBlockOf,
  completedSaarEmail,
  completedSaarOrganizations,
  completedSaarRecipients,
  completedSaarRecipientsIn,
  completedSaarsInScan,
  decodeCompletedSaars,
  defaultCompletedSaarOrganization,
  saarFullySigned,
  signedSaarBlocks,
  type CompletedSaar
} from '../app/application/signed-saar-routing.ts';
import type { OrganizationContact } from '../app/domain/organization-contacts.ts';
import type { SaarFormFields } from '../app/lib/saar-form-utils.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

import { readPageSource } from './page-source.ts';

const sha = 'ab'.repeat(32);
const fields = (signedFieldNames: string[]) => ({ signedFieldNames }) as unknown as SaarFormFields;

test('signature fields map to SAAR blocks by number first, then by the signer role', () => {
  assert.equal(completedSaarBlockOf('form1[0].#subform[0].Signature12[0]'), 12);
  assert.equal(completedSaarBlockOf('form1[0].#subform[1].SIG_17[0]'), 17);
  assert.equal(completedSaarBlockOf('Block21Signature'), 21);
  assert.equal(completedSaarBlockOf('topmostSubform[0].IAO_Signature[0]'), 22);
  assert.equal(completedSaarBlockOf('SupervisorSignature'), 17);
  assert.equal(
    completedSaarBlockOf('Signature18[0]'),
    undefined,
    'another block number is not one of the four'
  );
  assert.equal(
    completedSaarBlockOf('Signature18Supervisor'),
    undefined,
    'a number other than the four wins over a role word'
  );
  assert.equal(completedSaarBlockOf('Signature1221'), undefined);
  assert.equal(completedSaarBlockOf('Signature'), undefined);
  // A digit in an earlier part of the name is not the field's block.
  assert.equal(completedSaarBlockOf('page17[0].Signature22[0]'), 22);
});

test('a SAAR is complete only when blocks 12, 17, 21, and 22 are all signed', () => {
  const all = ['Signature12', 'Signature17', 'Signature21', 'Signature22'];
  assert.equal(saarFullySigned(fields(all)), true);
  assert.deepEqual(signedSaarBlocks(all.slice(0, 3)), [12, 17, 21]);
  assert.equal(saarFullySigned(fields(all.slice(0, 3))), false, 'waiting on the ISSM/ISSO');
  assert.equal(
    saarFullySigned(fields(['Signature12', 'Signature17', 'Signature22', 'Signature25'])),
    false,
    'Part IV is not the program manager'
  );
  assert.equal(saarFullySigned(fields([])), false);
  assert.equal(saarFullySigned(undefined), false);
});

test('only changed, readable, active SAARs that are fully signed are offered', () => {
  const signed = fields(['Signature12', 'Signature17', 'Signature21', 'Signature22']),
    half = fields(['Signature12']);
  const evidence = [
    {
      path: 'Organizations/GOV/GOV SAAR/Zulu_Test_GOV_SAAR_GEN_01JAN2026.pdf',
      filename: 'Zulu_Test_GOV_SAAR_GEN_01JAN2026.pdf'
    },
    {
      path: 'Organizations/GOV/GOV SAAR/Alpha_Test_GOV_SAAR_PRIV_01JAN2026.pdf',
      filename: 'Alpha_Test_GOV_SAAR_PRIV_01JAN2026.pdf'
    },
    {
      path: 'Organizations/GOV/GOV SAAR/Old_Test_GOV_SAAR_GEN_01JAN2026.pdf',
      filename: 'Old_Test_GOV_SAAR_GEN_01JAN2026.pdf',
      unchanged: true
    },
    {
      path: 'Organizations/GOV/GOV SAAR/Half_Test_GOV_SAAR_GEN_01JAN2026.pdf',
      filename: 'Half_Test_GOV_SAAR_GEN_01JAN2026.pdf'
    },
    {
      path: 'Organizations/GOV/GOV SAAR/Locked_Test_GOV_SAAR_GEN_01JAN2026.pdf',
      filename: 'Locked_Test_GOV_SAAR_GEN_01JAN2026.pdf',
      encryptedPdf: true
    },
    {
      path: 'Organizations/GOV/Cyber_Test_GOV_DoD_Cyber_01JAN2026.pdf',
      filename: 'Cyber_Test_GOV_DoD_Cyber_01JAN2026.pdf'
    }
  ];
  const found = completedSaarsInScan(
    evidence,
    item => ({
      containerSha256: sha.toUpperCase(),
      saarFields: item.filename.startsWith('Half') ? half : signed
    }),
    () => 'GOV'
  );
  assert.deepEqual(
    found.map(item => item.filename),
    ['Alpha_Test_GOV_SAAR_PRIV_01JAN2026.pdf', 'Zulu_Test_GOV_SAAR_GEN_01JAN2026.pdf']
  );
  assert.equal(found[0].sha256, sha, 'the checksum is stored lowercase');
  assert.equal(found[0].organization, 'GOV');
  assert.deepEqual(
    completedSaarsInScan(
      evidence.slice(0, 1),
      () => undefined,
      () => 'GOV'
    ),
    [],
    'a file with no digest was not checked'
  );
  assert.deepEqual(
    completedSaarsInScan(
      evidence.slice(0, 1),
      () => ({ containerSha256: 'nope', saarFields: signed }),
      () => 'GOV'
    ),
    []
  );
});

const contact = (
  id: string,
  organization: string,
  position: string,
  email?: string
): OrganizationContact => ({
  id,
  organization,
  position,
  name: `Contact ${id}`,
  methods: email ? [{ type: 'Email', value: email }] : []
});

test('recipients are the ISSM, ISSO, and System Administrator contacts with an email, grouped by organization', () => {
  const contacts = [
    contact('1', 'GOV', 'ISSM', 'Issm.Gov@Example.test'),
    contact('2', 'GOV', 'Supervisor', 'sup@example.test'),
    contact('3', 'GOV', 'System Administrator', 'sa@example.test'),
    contact('4', 'CTR', 'ISSO', 'isso@example.test'),
    contact('5', 'CTR', 'ISSM'),
    contact('6', 'NAVY', 'PM', 'pm@example.test')
  ];
  const recipients = completedSaarRecipients(contacts);
  assert.deepEqual(recipients.map(item => item.contactId).sort(), ['1', '3', '4']);
  assert.equal(recipients.find(item => item.contactId === '1')?.email, 'issm.gov@example.test');
  const organizations = completedSaarOrganizations(contacts);
  assert.deepEqual(organizations, ['CTR', 'GOV']);
  assert.equal(completedSaarBlockOf('InformationOwnerSignature'), 21);
  assert.deepEqual(
    completedSaarRecipientsIn(contacts, 'gov')
      .map(item => item.contactId)
      .sort(),
    ['1', '3'],
    'organization names match without regard to case'
  );
  const saar: CompletedSaar = {
    id: 'p',
    path: 'p.pdf',
    filename: 'p.pdf',
    organization: 'gov',
    sha256: sha
  };
  assert.equal(defaultCompletedSaarOrganization(saar, organizations), 'GOV');
  assert.equal(
    defaultCompletedSaarOrganization({ ...saar, organization: 'NAVY' }, organizations),
    '',
    'an organization with nobody to send to is not preselected'
  );
});

test('the draft and audit line name the SAAR, its checksum, and the one recipient', () => {
  const saar: CompletedSaar = {
    id: 'a',
    path: 'Organizations/GOV/GOV SAAR/Example_Avery_GOV_SAAR_GEN_01JAN2026.pdf',
    filename: 'Example_Avery_GOV_SAAR_GEN_01JAN2026.pdf',
    organization: 'GOV',
    sha256: sha
  };
  const [recipient] = completedSaarRecipients([contact('1', 'GOV', 'ISSO', 'isso@example.test')]);
  const email = completedSaarEmail('Synthetic System', saar, recipient);
  assert.match(email.subject, /Completed SAAR/);
  assert.match(email.subject, /Example_Avery_GOV_SAAR_GEN_01JAN2026/);
  codeDoesNotMatch(email.subject, /\.pdf/);
  assert.match(email.body, /blocks 12, 17, 21, and 22/);
  assert.match(email.body, /never ask you to provide a password/);
  assert.equal(
    completedSaarAuditAction(saar, recipient),
    `PREPARE COMPLETED SAAR EMAIL: file ${saar.path}; sha256 ${sha}; organization GOV; recipient ISSO isso@example.test`
  );
});

test('saved completed SAARs decode strictly, and an older review without them has none', () => {
  const good = {
    id: 'a',
    path: 'Organizations/a.pdf',
    filename: 'a.pdf',
    organization: '',
    sha256: sha
  };
  assert.deepEqual(decodeCompletedSaars(undefined), []);
  assert.deepEqual(decodeCompletedSaars([good]), [good]);
  assert.equal(decodeCompletedSaars('x'), undefined);
  assert.equal(decodeCompletedSaars([{ ...good, sha256: sha.toUpperCase() }]), undefined);
  assert.equal(decodeCompletedSaars([{ ...good, path: 'a\nb.pdf' }]), undefined);
  assert.equal(decodeCompletedSaars([{ ...good, filename: '' }]), undefined);
  assert.equal(decodeCompletedSaars([null]), undefined);
});

test('Daily Sync offers completed SAARs and the launcher attaches only the exact checked file', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const page = readPageSource(),
    review = read('../app/components/SyncReview.tsx'),
    panel = read('../app/components/CompletedSaarsPanel.tsx'),
    program = read('../portable-launcher/Program.cs');
  codeMatch(page, /completedSaars:completedSaarsInScan\(activeEvidence,/);
  codeMatch(review, /<CompletedSaarsPanel saars=\{pending\.completedSaars\}/);
  // The audit line is written before the draft is requested.
  const audit = panel.indexOf('services.audit(completedSaarAuditAction'),
    draft = panel.indexOf('services.draft(system.id,');
  assert.ok(audit > 0 && audit < draft);
  codeMatch(panel, /evidencePath:saar\.path,evidenceSha256:saar\.sha256/);
  assert.match(
    program,
    /storage\.StageOutlookEvidenceAttachment\(systemId, evidencePath, evidenceSha256\)/
  );
  assert.match(
    program,
    /bool attachEvidence = PortableStorage\.OutlookEvidenceRequested\(evidencePath, evidenceSha256, to, recipients\.Length\);/
  );
  assert.match(
    read('../portable-launcher/OutlookReportAttachment.cs'),
    /A completed SAAR can be emailed to one To recipient only/
  );
});
