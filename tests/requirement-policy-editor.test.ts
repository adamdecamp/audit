import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { RequirementPolicy } from '../app/domain/requirement-policy.ts';
import type { RequirementDraft } from '../app/application/requirement-policy-draft.ts';

// The requirement policy editor in Manage Systems, rendered in a jsdom page: what an operator can still change about a
// saved custom type, and what Use Built-in Rules hands back.

const { RequirementPolicyEditor } = await import('../app/components/RequirementPolicyEditor.tsx');
const { builtInRulesKeepingCustomTypes, draftFromPolicy, newCustomRow } =
  await import('../app/application/requirement-policy-draft.ts');

afterEach(cleanup);

const badgePolicy: RequirementPolicy = {
  requirements: [
    { kind: 'SAAR', audience: 'All Users' },
    { kind: 'DoD Cyber Cert', audience: 'All Users', renewalMonths: 12 },
    { kind: 'Badge Training', audience: 'All Users', renewalMonths: 6 }
  ],
  customTypes: [{ name: 'Badge Training', code: 'Badge_Training' }],
  dueSoonDays: 45
};

function editor(draft: RequirementDraft) {
  const changes: RequirementDraft[] = [];
  render(h(RequirementPolicyEditor, { draft, onChange: next => void changes.push(next) }));
  return changes;
}
const inputs = (suffix: string) =>
  [...document.querySelectorAll<HTMLInputElement>('input[aria-label]')].filter(input =>
    input.getAttribute('aria-label')!.endsWith(suffix)
  );

test('a saved custom type’s name and code cannot be changed, while a new type’s can', () => {
  const saved = draftFromPolicy(badgePolicy);
  editor({ ...saved, rows: [...saved.rows, newCustomRow()] });
  const names = inputs('Evidence Type Name'),
    codes = inputs('Filename Code');
  assert.equal(names.length, 2);
  assert.equal(names[0].value, 'Badge Training');
  assert.equal(names[0].readOnly, true, 'evidence is filed under the saved name');
  assert.equal(codes[0].value, 'Badge_Training');
  assert.equal(codes[0].readOnly, true, 'evidence is filed under the saved code');
  assert.equal(names[1].readOnly, false);
  assert.equal(codes[1].readOnly, false);
});

test('Use Built-in Rules hands back the built-in rules with the system’s custom types kept', () => {
  const draft = draftFromPolicy(badgePolicy),
    changes = editor(draft);
  fireEvent.click(screen.getByRole('button', { name: 'Use Built-in Rules' }));
  assert.deepEqual(changes, [builtInRulesKeepingCustomTypes(draft)]);
  assert.notDeepEqual(changes[0], draft);
});

test('Must Be Digitally Signed is offered for each required type and changes only that type', () => {
  const draft = draftFromPolicy({
      ...badgePolicy,
      requirements: badgePolicy.requirements.map(item =>
        item.kind === 'DoD Cyber Cert' ? { ...item, signatureRequired: true } : item
      )
    }),
    changes = editor(draft);
  const box = (label: string) =>
    screen.getByRole('checkbox', {
      name: `${label} Must Be Digitally Signed`
    }) as unknown as HTMLInputElement;
  assert.equal(box('DoD Cyber Cert').checked, true, 'the saved setting is shown');
  assert.equal(box('Badge Training').checked, false);
  assert.equal(box('Badge Training').disabled, false);
  assert.equal(
    box('User Agreement').disabled,
    true,
    'a type that is not required has nothing to sign'
  );
  fireEvent.click(box('Badge Training'));
  const row = (next: RequirementDraft, kind: string) => next.rows.find(item => item.kind === kind)!;
  assert.equal(row(changes[0], 'Badge Training').signatureRequired, true);
  assert.equal(row(changes[0], 'DoD Cyber Cert').signatureRequired, true, 'others are unchanged');
  assert.ok(!row(changes[0], 'SAAR').signatureRequired);
});
