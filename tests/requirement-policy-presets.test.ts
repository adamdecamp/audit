import test from 'node:test';
import assert from 'node:assert/strict';
import {
  doeRequirementPolicy,
  nnsaRequirementPolicy,
  requirementPolicyPresets
} from '../app/domain/requirement-policy-presets.ts';
import {
  customCodeInsideBuiltInName,
  customTypeProblem,
  decodeRequirementPolicy,
  kindLabelUnder,
  maxCustomTypes,
  type RequirementPolicy
} from '../app/domain/requirement-policy.ts';
import {
  draftFromPolicy,
  draftStartingFrom,
  policyFromDraft
} from '../app/application/requirement-policy-draft.ts';
import { builtInArtifactKindFromFilename } from '../app/lib/filename-utils.ts';

// The DOE and NNSA starting points the requirement editor offers, and filling the editor from another policy.

test('each preset is a valid policy that the editor saves back unchanged', () => {
  for (const preset of requirementPolicyPresets) {
    assert.deepEqual(decodeRequirementPolicy(preset.policy), preset.policy, preset.name);
    const saved = policyFromDraft(draftFromPolicy(preset.policy));
    assert.ok('policy' in saved, preset.name);
    assert.deepEqual(saved.policy, preset.policy, preset.name);
  }
});

test('the DOE preset drops the DoD-only types and shows the built-in ones under DOE names', () => {
  const kinds = doeRequirementPolicy.requirements.map(item => item.kind);
  assert.ok(!kinds.includes('8140 Cert Memo'));
  assert.ok(!kinds.includes('DTA Training'));
  assert.equal(kindLabelUnder(doeRequirementPolicy, 'SAAR'), 'Access Request');
  assert.equal(kindLabelUnder(doeRequirementPolicy, 'DoD Cyber Cert'), 'Cyber Awareness Training');
  assert.equal(kindLabelUnder(doeRequirementPolicy, 'User Agreement'), 'Rules of Behavior');
  // A DOE awareness certificate named for what it is lands on the type the preset shows as Cyber Awareness Training.
  assert.equal(
    builtInArtifactKindFromFilename('Brown_Jacob_(LM)_Cyber_Awareness_26AUG2026.pdf'),
    'DoD Cyber Cert'
  );
  for (const requirement of doeRequirementPolicy.requirements)
    if (requirement.kind !== 'SAAR')
      assert.equal(requirement.renewalMonths, 12, `${requirement.kind} is renewed yearly`);
});

test('the NNSA preset adds the SF 312 and the yearly security refresher with codes no built-in type reads', () => {
  const types = nnsaRequirementPolicy.customTypes ?? [];
  assert.deepEqual(
    types.map(type => type.name),
    ['SF 312 Nondisclosure', 'Security Refresher Briefing']
  );
  for (const type of types) {
    assert.equal(customTypeProblem(type), undefined, type.name);
    assert.equal(customCodeInsideBuiltInName(type.code), undefined, type.name);
  }
  const requirement = (kind: string) =>
    nnsaRequirementPolicy.requirements.find(item => item.kind === kind);
  assert.equal(requirement('SF 312 Nondisclosure')?.renewalMonths, undefined, 'signed once');
  assert.equal(requirement('Security Refresher Briefing')?.renewalMonths, 12);
});

const badge = { name: 'Badge Training', code: 'Badge_Training' };
const badgePolicy: RequirementPolicy = {
  requirements: [
    { kind: 'SAAR', audience: 'All Users' },
    { kind: 'Badge Training', audience: 'All Users', renewalMonths: 6 }
  ],
  customTypes: [badge]
};

test('filling the editor from a preset keeps the system’s own custom types', () => {
  const next = draftStartingFrom(draftFromPolicy(badgePolicy), nnsaRequirementPolicy);
  assert.ok(next);
  const badgeRow = next.rows.find(row => row.kind === 'Badge Training');
  assert.equal(badgeRow?.saved, true, 'its name and code stay fixed');
  const presetRows = next.rows.filter(row => row.custom && row.kind !== 'Badge Training');
  assert.ok(
    presetRows.every(row => !row.saved),
    'the preset’s types are new to this system, so they can still be renamed'
  );
  const saved = policyFromDraft(next);
  assert.ok('policy' in saved);
  assert.deepEqual(saved.policy.customTypes, [...nnsaRequirementPolicy.customTypes!, badge]);
  assert.deepEqual(
    saved.policy.requirements.find(item => item.kind === 'Badge Training'),
    { kind: 'Badge Training', audience: 'All Users', renewalMonths: 6 }
  );
  assert.deepEqual(saved.policy.typeLabels, nnsaRequirementPolicy.typeLabels);
});

test('a custom type both policies list keeps the system’s code and takes the other requirement', () => {
  const own: RequirementPolicy = {
    requirements: [
      { kind: 'SAAR', audience: 'All Users' },
      { kind: 'Security Refresher Briefing', audience: 'Privileged Users', renewalMonths: 24 }
    ],
    customTypes: [{ name: 'security refresher briefing', code: 'Sec_Refresher' }]
  };
  const next = draftStartingFrom(draftFromPolicy(own), nnsaRequirementPolicy);
  assert.ok(next);
  const rows = next.rows.filter(row => row.custom);
  assert.equal(rows.length, 2, 'the type is listed once');
  const refresher = rows.find(row => row.code === 'Sec_Refresher');
  assert.equal(refresher?.kind, 'security refresher briefing');
  assert.equal(refresher?.saved, true);
  assert.equal(refresher?.choice, 'All Users');
  assert.equal(refresher?.renewalMonths, '12');
});

test('a starting point that would pass the custom type limit is refused', () => {
  const many: RequirementPolicy = {
    requirements: [{ kind: 'SAAR', audience: 'All Users' }],
    customTypes: Array.from({ length: maxCustomTypes - 1 }, (_, index) => ({
      name: `Local Course ${String.fromCharCode(65 + index)}`,
      code: `Local_Course_${String.fromCharCode(65 + index)}`
    }))
  };
  assert.equal(draftStartingFrom(draftFromPolicy(many), nnsaRequirementPolicy), undefined);
  assert.ok(draftStartingFrom(draftFromPolicy(many), doeRequirementPolicy));
});
