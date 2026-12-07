import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  decodeRequirementPolicy,
  defaultRequirementPolicy,
  describeRequirementPolicyChange,
  kindLabelUnder,
  sameRequirementPolicy,
  type RequirementPolicy
} from '../app/domain/requirement-policy.ts';
import { draftFromPolicy, policyFromDraft } from '../app/application/requirement-policy-draft.ts';
import {
  kindLabelFor,
  kindLabelForSystems,
  kindLabelsFor,
  registerSystemRequirementPolicies
} from '../app/domain/user-requirements.ts';
import {
  individualNotificationBody,
  notificationBody,
  notificationWordingFor
} from '../app/application/notification-utils.ts';
import { registerSystemTimeZones } from '../app/lib/compliance-time-zone.ts';
import { userNextSteps } from '../app/application/user-next-steps.ts';
import type { UserRecord } from '../app/domain/tracker-models.ts';
import { codeMatch } from './code-match.ts';

import { readPageSource } from './page-source.ts';

// Synthetic records only; no operational data.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const saar = { kind: 'SAAR', audience: 'All Users' } as const;
const named: RequirementPolicy = {
  ...structuredClone(defaultRequirementPolicy),
  typeLabels: [
    { kind: 'SAAR', label: 'Access Request (DD 2875)' },
    { kind: 'DoD Cyber Cert', label: 'Cyber Awareness' }
  ]
};

test('a display name is a short plain name that no other type already has', () => {
  assert.deepEqual(decodeRequirementPolicy(named)?.typeLabels, named.typeLabels);
  assert.equal(kindLabelUnder(named, 'SAAR'), 'Access Request (DD 2875)');
  assert.equal(kindLabelUnder(named, 'User Agreement'), 'User Agreement');
  assert.ok(
    decodeRequirementPolicy({
      requirements: [saar],
      typeLabels: [{ kind: 'SAAR', label: 'saar' }]
    }),
    'a type may restate its own name in another case'
  );
  for (const [label, typeLabels] of [
    ['empty list', []],
    ['unknown type', [{ kind: 'Badge Training', label: 'Badge' }]],
    [
      'repeated type',
      [
        { kind: 'SAAR', label: 'A1' },
        { kind: 'SAAR', label: 'B1' }
      ]
    ],
    ['too short', [{ kind: 'SAAR', label: 'A' }]],
    ['too long', [{ kind: 'SAAR', label: 'A'.repeat(41) }]],
    ['padded', [{ kind: 'SAAR', label: ' Access' }]],
    ['double space', [{ kind: 'SAAR', label: 'Access  Request' }]],
    ['bad character', [{ kind: 'SAAR', label: 'Access <Request>' }]],
    ['another type’s name', [{ kind: 'SAAR', label: 'User Agreement' }]],
    [
      'two types shown alike',
      [
        { kind: 'SAAR', label: 'Access' },
        { kind: 'User Agreement', label: 'access' }
      ]
    ],
    ['extra field', [{ kind: 'SAAR', label: 'Access', note: 'x' }]]
  ] as const)
    assert.equal(decodeRequirementPolicy({ requirements: [saar], typeLabels }), undefined, label);
  assert.equal(
    decodeRequirementPolicy({
      requirements: [saar],
      customTypes: [{ name: 'Badge Training', code: 'Badge_Training' }],
      typeLabels: [{ kind: 'SAAR', label: 'Badge Training' }]
    }),
    undefined,
    'not a custom type’s name either'
  );
  assert.ok(!sameRequirementPolicy(named, undefined));
  assert.equal(
    describeRequirementPolicyChange(undefined, named),
    'SAAR shown as Access Request (DD 2875); DoD Cyber Cert shown as Cyber Awareness'
  );
  assert.equal(
    describeRequirementPolicyChange(named, undefined),
    'SAAR shown by its own name again; DoD Cyber Cert shown by its own name again'
  );
});

test('each system shows its own names, and views across systems use a name only when they agree', () => {
  registerSystemTimeZones([
    { id: 'named', timeZone: 'UTC' },
    { id: 'standard', timeZone: 'UTC' }
  ]);
  registerSystemRequirementPolicies([
    { id: 'named', requirementPolicy: named },
    { id: 'standard' }
  ]);
  assert.equal(kindLabelFor('SAAR', 'named'), 'Access Request (DD 2875)');
  assert.equal(kindLabelFor('SAAR', 'standard'), 'SAAR');
  assert.equal(kindLabelForSystems('SAAR', ['named']), 'Access Request (DD 2875)');
  assert.equal(kindLabelForSystems('SAAR', ['named', 'standard']), 'SAAR');
  assert.equal(kindLabelsFor('named')['DoD Cyber Cert'], 'Cyber Awareness');
  const user: UserRecord = {
    id: 'u1',
    systemId: 'named',
    organization: 'GOV',
    affiliatedOrganizations: [],
    last: 'Ames',
    first: 'Test',
    middle: '',
    email: 'ames@example.test',
    disabled: false,
    roles: ['General'],
    privilegedUsernames: [],
    privilegedTypes: [],
    artifacts: []
  };
  const steps = userNextSteps(user, new Date('2026-11-27T12:00:00Z')).steps.join('\n');
  assert.match(steps, /Access Request \(DD 2875\): missing\./);
  assert.match(steps, /Cyber Awareness: missing\./);
  assert.match(steps, /User Agreement: missing\./);
  registerSystemRequirementPolicies([]);
});

test('notices use the display names in their wording and keep the standard filenames', () => {
  const wording = notificationWordingFor([named]);
  assert.deepEqual(wording.labels, {
    SAAR: 'Access Request (DD 2875)',
    'DoD Cyber Cert': 'Cyber Awareness'
  });
  const body = notificationBody('Missing', 'SAAR', wording);
  assert.match(body, /we do not have a current Access Request \(DD 2875\) for your account\./);
  assert.match(
    body,
    /Please complete and return the Access Request \(DD 2875\) using the filename format below\./
  );
  assert.match(
    body,
    /Format: Last_First_\(ORG\)_GEN_SAAR_DDMMMYYYY\.pdf/,
    'the filename standard is unchanged'
  );
  const individual = individualNotificationBody(
    [{ state: 'Overdue', requirement: 'DoD Cyber Cert' }],
    1,
    wording
  );
  assert.match(individual, /• Cyber Awareness — Overdue/);
  assert.match(
    individual,
    /Cyber Awareness\nFormat: Last_First_\(ORG\)_DoD_Cyber_Cert_DDMMMYYYY\.pdf/
  );
  assert.equal(
    notificationWordingFor([named, defaultRequirementPolicy]).labels,
    undefined,
    'systems that disagree get the built-in names'
  );
  assert.equal(
    notificationBody('Missing', 'SAAR', notificationWordingFor([defaultRequirementPolicy])),
    notificationBody('Missing', 'SAAR'),
    'built-in names leave drafts unchanged'
  );
});

test('the editor stores only names that differ, and refuses a name another type has', () => {
  const draft = draftFromPolicy(named);
  assert.equal(draft.rows[0].label, 'Access Request (DD 2875)');
  const round = policyFromDraft(draft);
  assert.ok('policy' in round);
  assert.deepEqual(round.policy.typeLabels, named.typeLabels);
  const same = policyFromDraft({
    ...draftFromPolicy(),
    rows: draftFromPolicy().rows.map(row => (row.kind === 'SAAR' ? { ...row, label: 'SAAR' } : row))
  });
  assert.ok(
    'policy' in same && same.policy.typeLabels === undefined,
    'a type shown by its own name stores nothing'
  );
  assert.match(
    (
      policyFromDraft({
        ...draftFromPolicy(),
        rows: draftFromPolicy().rows.map(row =>
          row.kind === 'SAAR' ? { ...row, label: 'User Agreement' } : row
        )
      }) as { error: string }
    ).error,
    /^SAAR: User Agreement is already the name of another evidence type\./
  );
  assert.match(
    (
      policyFromDraft({
        ...draftFromPolicy(),
        rows: draftFromPolicy().rows.map(row =>
          row.kind === 'SAAR' ? { ...row, label: 'Access <Form>' } : row
        )
      }) as { error: string }
    ).error,
    /^SAAR: use 2 to 40/
  );
});

test('screens show the names while stored values, files, and the audit log keep the built-in names', () => {
  const page = readPageSource(),
    header = read('../app/components/DirectoryHeader.tsx'),
    modal = read('../app/components/UserModal.tsx'),
    messages = read('../app/components/MessageAutomation.tsx'),
    csv = read('../app/application/csv-utils.ts'),
    picker = read('../app/components/EvidenceFilePicker.tsx'),
    validation = read('../portable-launcher/PortableManifestValidation.cs');
  codeMatch(
    page,
    /directoryColumns\.map\(\(\[label,kind\]\)=>\[policy&&kindLabelUnder\(policy,kind\)!==kind\?kindLabelUnder\(policy,kind\):label,kind\] as const\)/
  );
  codeMatch(
    header,
    /<option key=\{value\} value=\{value\}>\{props\.kindLabels\?\.\[value\]\?\?value\}<\/option>/,
    'the filter value stays the stored type'
  );
  codeMatch(modal, /<strong>\{kindLabelFor\(k,draft\.systemId\)\}<\/strong>/);
  codeMatch(
    modal,
    /<option key=\{kind\} value=\{kind\}>\{kindLabelFor\(kind,draft\.systemId\)\}<\/option>/
  );
  assert.match(
    modal,
    /APPROVE COMPLIANCE EXCEPTION: \$\{draft\.last\}, \$\{draft\.first\}; \$\{item\.artifact\};/,
    'the audit log keeps the stored type'
  );
  codeMatch(messages, /<option key=\{k\} value=\{k\}>\{kindName\(k\)\}<\/option>/);
  codeMatch(
    messages,
    /subject=outlookDraftSubject\('Action Required',systemName,wording\.labels\?\.\[selectedKind\]\?\?selectedKind,/
  );
  codeMatch(csv, /\.\.\.columns\.map\(kind=>kindLabelFor\(kind,system\.id\)\)/);
  assert.match(picker, /<strong>\{label\}<\/strong>/);
  assert.match(
    validation,
    /private static void ValidateTypeLabels\(object raw, List<string> customNames\)/
  );
});

test('the next item due in User Next Steps uses the display name too', () => {
  registerSystemTimeZones([{ id: 'named', timeZone: 'UTC' }]);
  registerSystemRequirementPolicies([{ id: 'named', requirementPolicy: named }]);
  const artifacts = [
    { kind: 'SAAR', filename: 'Ames_Test_(GOV)_GEN_SAAR_01JUN2026.pdf' },
    { kind: 'DoD Cyber Cert', filename: 'Ames_Test_(GOV)_DoD_Cyber_Cert_01MAR2026.pdf' },
    { kind: 'User Agreement', filename: 'Ames_Test_(GOV)_User_Agreement_01JUN2026.pdf' }
  ];
  const user: UserRecord = {
    id: 'u1',
    systemId: 'named',
    organization: 'GOV',
    affiliatedOrganizations: [],
    last: 'Ames',
    first: 'Test',
    middle: '',
    email: 'ames@example.test',
    disabled: false,
    roles: ['General'],
    privilegedUsernames: [],
    privilegedTypes: [],
    artifacts
  };
  const next = userNextSteps(user, new Date('2026-11-27T12:00:00Z'));
  assert.equal(next.summary, 'Nothing is needed now. Every required item is current.');
  assert.ok(
    next.steps.some(step => /^Next item due: Cyber Awareness in \d+ days\.$/.test(step)),
    next.steps.join(' | ')
  );
  registerSystemRequirementPolicies([]);
});
