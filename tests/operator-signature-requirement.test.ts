import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PDFDocument, PDFHexString, PDFString } from 'pdf-lib';
import { draftFromPolicy, policyFromDraft } from '../app/application/requirement-policy-draft.ts';
import {
  decodeRequirementPolicy,
  defaultRequirementPolicy,
  describeRequirementPolicyChange,
  sameRequirementPolicy,
  signatureRequiredKindsUnder,
  type RequirementPolicy
} from '../app/domain/requirement-policy.ts';
import {
  isRecordedEvidence,
  rawPdfHasSignature,
  recordedEvidenceKeys,
  signatureRequiredFor
} from '../app/lib/evidence-signature.ts';
import {
  assertDigitalSignature,
  inspectEvidenceBytes,
  validateReadableOrStrictEncryptedEvidence
} from '../app/application/evidence-validation.ts';
import { readPageSource } from './page-source.ts';
import { codeMatch } from './code-match.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const agreement = 'Shaw_Vivian_(GOV)_User_Agreement_08JAN2026.pdf',
  cyber = 'Shaw_Vivian_(GOV)_DoD_Cyber_Cert_08JAN2026.pdf';
const signedAgreements: RequirementPolicy = {
  ...defaultRequirementPolicy,
  requirements: defaultRequirementPolicy.requirements.map(requirement =>
    requirement.kind === 'User Agreement'
      ? { ...requirement, signatureRequired: true as const }
      : requirement
  )
};

const placeholderRanges = '1111111111 2222222222 3333333333';

/** Writes the real offsets of the signature's hex /Contents into its /ByteRange, as a signer does. Zero padding keeps every offset in place. */
function frameSignature(bytes: Uint8Array) {
  const text = Buffer.from(bytes).toString('latin1'),
    start = text.indexOf('<00ff>'),
    end = start + '<00ff>'.length,
    pad = (value: number) => String(value).padStart(10, '0');
  const framed = text.replace(
    placeholderRanges,
    `${pad(start)} ${pad(end)} ${pad(text.length - end)}`
  );
  assert.notEqual(framed, text, 'the test PDF shows its signature dictionary');
  return new Uint8Array(Buffer.from(framed, 'latin1'));
}

/** A one-page PDF, optionally with a signature field that is signed or left empty. */
async function makePdf(options: { signature?: 'signed' | 'empty'; objectStreams?: boolean } = {}) {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  if (options.signature) {
    const form = pdf.getForm(),
      field: Record<string, unknown> = {
        FT: 'Sig',
        T: PDFString.of('Signature1'),
        Type: 'Annot',
        Subtype: 'Widget',
        Rect: [0, 0, 0, 0]
      };
    if (options.signature === 'signed')
      field.V = pdf.context.register(
        pdf.context.obj({
          Type: 'Sig',
          Filter: 'Adobe.PPKLite',
          ByteRange: [0, 1111111111, 2222222222, 3333333333],
          Contents: PDFHexString.of('00ff')
        })
      );
    form.acroForm.addField(pdf.context.register(pdf.context.obj(field as never)));
  }
  const saved = await pdf.save({ useObjectStreams: options.objectStreams ?? false });
  return options.signature === 'signed' && !options.objectStreams ? frameSignature(saved) : saved;
}

/** Marks a saved PDF as encrypted, as an owner-password PDF is; pdf-lib then refuses to open it. */
function encrypt(bytes: Uint8Array) {
  const text = Buffer.from(bytes).toString('latin1'),
    marked = text
      .replace(/\nxref\b/, '\n99 0 obj\n<< /Filter /Standard /V 1 /R 2 >>\nendobj\nxref')
      .replace(/trailer\s*<</, (match: string) => `${match}\n/Encrypt 99 0 R`);
  assert.notEqual(marked, text);
  return new Uint8Array(Buffer.from(marked, 'latin1'));
}

const validate = (bytes: Uint8Array, filename: string, signatureRequiredFor?: string) =>
  validateReadableOrStrictEncryptedEvidence(
    inspectEvidenceBytes(filename, bytes),
    filename,
    `Organizations/GOV/${filename}`,
    '',
    undefined,
    { signatureRequiredFor }
  );

test('a system stores Must Be Digitally Signed on a requirement, and only as true', () => {
  const stored = decodeRequirementPolicy(signedAgreements);
  assert.ok(stored);
  assert.deepEqual(signatureRequiredKindsUnder(stored), ['User Agreement']);
  assert.deepEqual(
    signatureRequiredKindsUnder(defaultRequirementPolicy),
    [],
    'the built-in rules require no signatures'
  );
  const withValue = (value: unknown) =>
    decodeRequirementPolicy({
      requirements: [
        { kind: 'SAAR', audience: 'All Users' },
        { kind: 'User Agreement', audience: 'All Users', signatureRequired: value }
      ]
    });
  assert.equal(withValue(false), undefined);
  assert.equal(withValue('yes'), undefined);
  assert.ok(withValue(true));
});

test('turning the setting on or off is a policy change, recorded in the audit log', () => {
  assert.equal(sameRequirementPolicy(signedAgreements, defaultRequirementPolicy), false);
  assert.match(
    describeRequirementPolicyChange(defaultRequirementPolicy, signedAgreements),
    /User Agreement: all users, renewed every 12 months, digitally signed/
  );
  assert.match(
    describeRequirementPolicyChange(signedAgreements, defaultRequirementPolicy),
    /User Agreement: all users, renewed every 12 months$/
  );
});

test('the Manage Systems editor keeps the setting through a save', () => {
  const draft = draftFromPolicy(signedAgreements),
    row = draft.rows.find(item => item.kind === 'User Agreement')!;
  assert.equal(row.signatureRequired, true);
  assert.equal(!!draft.rows.find(item => item.kind === 'DoD Cyber Cert')!.signatureRequired, false);
  const saved = policyFromDraft(draft);
  assert.ok('policy' in saved);
  assert.ok(sameRequirementPolicy(saved.policy, signedAgreements));
  const turnedOff = policyFromDraft({
    ...draft,
    rows: draft.rows.map(item =>
      item.kind === 'User Agreement' ? { ...item, signatureRequired: false } : item
    )
  });
  assert.ok(
    'policy' in turnedOff && sameRequirementPolicy(turnedOff.policy, defaultRequirementPolicy)
  );
  const editor = read('../app/components/RequirementPolicyEditor.tsx');
  codeMatch(
    editor,
    /<input type="checkbox" aria-label=\{`\$\{label\} Must Be Digitally Signed`\} checked=\{!!row\.signatureRequired\} disabled=\{row\.choice==='Not Required'\}/
  );
});

test('only the types a system marks need a signature', () => {
  const kinds = signatureRequiredKindsUnder(signedAgreements);
  assert.equal(signatureRequiredFor('User Agreement', kinds), 'User Agreement');
  assert.equal(signatureRequiredFor('DoD Cyber Cert', kinds), undefined);
  assert.equal(signatureRequiredFor(undefined, kinds), undefined);
});

test('a file of a marked type is refused unless its PDF is digitally signed', async () => {
  const unsigned = await makePdf();
  await assert.rejects(
    validate(unsigned, agreement, 'User Agreement'),
    /is not digitally signed\. This information system requires User Agreement evidence to carry a digital signature/
  );
  await assert.rejects(
    validate(await makePdf({ signature: 'empty' }), agreement, 'User Agreement'),
    /is not digitally signed/,
    'an unsigned signature field does not count'
  );
  assert.equal(
    await validate(unsigned, agreement),
    false,
    'without the setting, no signature is needed'
  );
  assert.equal(await validate(unsigned, cyber), false);
  assert.equal(
    await validate(await makePdf({ signature: 'signed' }), agreement, 'User Agreement'),
    false
  );
  const compressed = await makePdf({ signature: 'signed', objectStreams: true });
  assert.equal(rawPdfHasSignature(compressed), false);
  assert.equal(
    await validate(compressed, agreement, 'User Agreement'),
    false,
    'a signature inside an object stream is found through the signature field'
  );
  assert.equal(
    await validate(encrypt(await makePdf({ signature: 'signed' })), agreement, 'User Agreement'),
    true,
    'an encrypted PDF is judged by its raw signature dictionary'
  );
  await assert.rejects(
    validate(encrypt(unsigned), agreement, 'User Agreement'),
    /is not digitally signed/
  );
  await assert.rejects(
    assertDigitalSignature(inspectEvidenceBytes(agreement, unsigned), agreement, 'User Agreement'),
    /is not digitally signed/
  );
});

test('a signature counts only when its ranges frame the hex /Contents string in this file', async () => {
  const signed = await makePdf({ signature: 'signed' }),
    text = Buffer.from(signed).toString('latin1'),
    pad = (value: number) => String(value).padStart(10, '0');
  const ranges = /\/ByteRange\s*\[\s*0\s+(\d{10})\s+(\d{10})\s+(\d{10})\s*\]/.exec(text);
  assert.ok(ranges, 'the signed test PDF shows its ranges');
  const [firstLength, second, secondLength] = ranges.slice(1, 4).map(Number),
    framed = `${ranges[1]} ${ranges[2]} ${ranges[3]}`;
  // Each change keeps the file's length, so every other offset stays where it was.
  const change = (from: string, to: string) => {
    assert.equal(to.length, from.length);
    const changed = text.replace(from, to);
    assert.notEqual(changed, text);
    return new Uint8Array(Buffer.from(changed, 'latin1'));
  };
  assert.equal(rawPdfHasSignature(signed), true);
  const appended = new Uint8Array(signed.length + 40);
  appended.set(signed);
  appended.set(new TextEncoder().encode('\n% a later incremental update\n%%EOF\n'), signed.length);
  assert.equal(
    rawPdfHasSignature(appended),
    true,
    'an incremental update after signing keeps the signature'
  );
  assert.equal(
    rawPdfHasSignature(change(framed, `${pad(100)} ${pad(300)} ${pad(50)}`)),
    false,
    'ranges copied from another file do not frame /Contents here'
  );
  assert.equal(
    rawPdfHasSignature(
      change(framed, `${pad(firstLength)} ${pad(second)} ${pad(secondLength + 1)}`)
    ),
    false,
    'the second range ends inside the file'
  );
  assert.equal(
    rawPdfHasSignature(
      change(framed, `${pad(firstLength + 1)} ${pad(second)} ${pad(secondLength)}`)
    ),
    false,
    'the gap is exactly the hex string'
  );
  assert.equal(
    rawPdfHasSignature(change(ranges[0], ranges[0].replace(/\[(\s*)0/, '[$11'))),
    false,
    'the first range starts at the beginning of the file'
  );
  assert.equal(
    rawPdfHasSignature(
      new TextEncoder().encode('%PDF-1.7 /ByteRange [0 10 300 50] /Contents <00ff> %%EOF')
    ),
    false,
    'a pasted signature dictionary is not a signature'
  );
});

test('uploads and Sync apply the system setting; evidence already recorded is not held to it', () => {
  const filename = 'Shaw_Vivian_(GOV)_User_Agreement_08JAN2026.pdf.zip',
    path = `Organizations/GOV/GOV User Agreement/${filename}`,
    keys = recordedEvidenceKeys([{ systemId: 'system-a', artifacts: [{ filename, path }] }]);
  assert.equal(
    isRecordedEvidence(
      keys,
      'system-a',
      'REWORK_Shaw_Vivian_(GOV)_User_Agreement_08JAN2026.pdf.zip',
      ''
    ),
    true
  );
  for (const marked of [
    'REWORK-Shaw_Vivian_(GOV)_User_Agreement_08JAN2026.pdf.zip',
    'rework Shaw_Vivian_(GOV)_User_Agreement_08JAN2026.pdf.zip',
    'REWORK_REWORK_Shaw_Vivian_(GOV)_User_Agreement_08JAN2026.pdf.zip'
  ])
    assert.equal(
      isRecordedEvidence(keys, 'system-a', marked, ''),
      true,
      `${marked} is recorded evidence under any REWORK marker Sync drops`
    );
  assert.equal(
    isRecordedEvidence(
      keys,
      'system-a',
      'Shaw_Vivian_(GOV)_User_Agreement_09FEB2026.pdf',
      'Organizations/GOV/Shaw_Vivian_(GOV)_User_Agreement_09FEB2026.pdf'
    ),
    false
  );
  assert.equal(
    isRecordedEvidence(keys, 'system-b', filename, path),
    false,
    'evidence recorded in one system does not excuse the same path in another'
  );
  assert.equal(isRecordedEvidence(keys, 'system-b', filename, ''), false, 'or the same filename');
  const page = readPageSource(),
    storage = read('../app/services/evidence-storage.ts'),
    recheck = read('../app/application/evidence-recheck.ts');
  codeMatch(
    page,
    /function syncSignatureRequirement\(systemId:string,filename:string,path:string\)\{return isRecordedEvidence\(recordedEvidence,systemId,filename,path\)\?undefined:signatureRequiredFor\(artifactKindFromFilename\(withoutReworkMarker\(filename\),systemId\),signatureRequiredKindsUnder\(requirementPolicyFor\(systemId\)\),required=>kindLabelFor\(required,systemId\)\)\}/
  );
  codeMatch(
    page,
    /recheck\(operationSignal=>portableFile\(ref,operationSignal\),cleanName,cleanPath,syncSignatureRequirement\(dir\.systemId,cleanName,cleanPath\),filenameMatchesKind\(withoutReworkMarker\(cleanName\),'SAAR'\)\)/
  );
  codeMatch(
    page,
    /\{signatureRequiredFor:syncSignatureRequirement\(effectiveSelected,cleanName,path\)\}/
  );
  codeMatch(
    recheck,
    /checkEvidenceOffThread\(loaded\.bytes,filename,withoutReworkMarker\(filename\),path,rootName,operationSignal,\{signatureRequiredFor,readSaarFields\}\)/
  );
  codeMatch(
    storage,
    /try\{await assertDigitalSignature\(inspected,source\.name,uploadSignatureRequirement\(user\.systemId,kind\)\)\}catch\(error\)\{throw new InputError/
  );
  codeMatch(
    storage,
    /\{signatureRequiredFor:uploadSignatureRequirement\(user\.systemId,kind\)\}\),\{timeoutMs:120000/
  );
  const launcher = read('../portable-launcher/PortableManifestValidation.cs');
  assert.match(launcher, /"renewalMonths", "signatureRequired" \}/);
});

test('the signature check reuses the PDF the content check already opened', () => {
  const validation = read('../app/application/evidence-validation.ts');
  codeMatch(validation, /opened=await PDFDocument\.load\(inspected\.pdfBytes\)/);
  codeMatch(
    validation,
    /await assertDigitalSignature\(inspected,filename,options\.signatureRequiredFor,opened\);/
  );
  codeMatch(
    validation,
    /pdfHasSignedSignatureField\(opened\?\?await/,
    'a PDF is opened again only when the caller has none'
  );
});

test('the unsigned-evidence message names the type the way the system shows it', async () => {
  const kinds = signatureRequiredKindsUnder(signedAgreements),
    shown = (kind: string) => (kind === 'User Agreement' ? 'Rules of Behavior' : kind);
  assert.equal(signatureRequiredFor('User Agreement', kinds, shown), 'Rules of Behavior');
  assert.equal(signatureRequiredFor('DoD Cyber Cert', kinds, shown), undefined);
  await assert.rejects(
    validate(await makePdf(), agreement, signatureRequiredFor('User Agreement', kinds, shown)),
    /This information system requires Rules of Behavior evidence to carry a digital signature/
  );
  // The name is looked up before the check goes to the PDF worker, which has no system policies.
  const page = readPageSource(),
    storage = read('../app/services/evidence-storage.ts');
  codeMatch(
    storage,
    /signatureRequiredFor\(kind,signatureRequiredKindsUnder\(requirementPolicyFor\(systemId\)\),required=>kindLabelFor\(required,systemId\)\)/
  );
  codeMatch(
    page,
    /signatureRequiredKindsUnder\(requirementPolicyFor\(systemId\)\),required=>kindLabelFor\(required,systemId\)\)\}/
  );
});
