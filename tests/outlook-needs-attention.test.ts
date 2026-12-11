import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { UserRecord } from '../app/domain/tracker-models.ts';
import type { RequirementPolicy } from '../app/domain/requirement-policy.ts';

// Outlook's Needs Attention list rendered in a jsdom page with a stub launcher: correcting a held attachment offers only
// the selected system's evidence types, and the list still reports the last correction once it is empty.

const { OutlookNeedsAttention } = await import('../app/components/OutlookNeedsAttention.tsx');
const { registerSystemRequirementPolicies } = await import('../app/domain/user-requirements.ts');
const { defaultRequirementPolicy } = await import('../app/domain/requirement-policy.ts');

afterEach(() => {
  cleanup();
  registerSystemRequirementPolicies([]);
});

const badgePolicy: RequirementPolicy = {
  ...structuredClone(defaultRequirementPolicy),
  requirements: [
    ...structuredClone(defaultRequirementPolicy).requirements,
    { kind: 'Badge Training', audience: 'All Users', renewalMonths: 6 }
  ],
  customTypes: [{ name: 'Badge Training', code: 'BDG_TRN' }]
};
const ames = (systemId: string): UserRecord => ({
  id: `ames-${systemId}`,
  systemId,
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
});
const held = {
  id: 'a'.repeat(32),
  reason: 'filename',
  detail: 'The filename does not match the sender.',
  filename: 'Ames_Test_(GOV)_BDG_TRN_01OCT2026.pdf',
  code: 'BDG_TRN',
  organization: 'GOV',
  sender: 'ames@example.test',
  receivedUtc: '2026-10-01T12:00:00Z'
};

async function open(systemId: string, answers: unknown[]) {
  registerSystemRequirementPolicies([
    { id: 'sys-badge', requirementPolicy: badgePolicy },
    { id: 'sys-plain' }
  ]);
  const requests: { action: string; init?: RequestInit }[] = [];
  render(
    h(OutlookNeedsAttention, {
      systemId,
      users: [ames(systemId)],
      refreshKey: 0,
      request: async (action, init) => {
        requests.push({ action, init });
        return Response.json(answers.shift() ?? { held: [], organizations: ['GOV'] });
      }
    })
  );
  for (let tries = 0; tries < 100 && !screen.queryByRole('button', { name: 'Correct' }); tries++)
    await act(async () => await new Promise(resolve => setTimeout(resolve, 5)));
  return requests;
}
const typeChoice = () => screen.getByLabelText('Artifact Type') as unknown as HTMLSelectElement;
const offered = () => [...typeChoice().options].map(option => option.value).filter(Boolean);

test('a held file is corrected with the selected system’s evidence types only', async () => {
  await open('sys-badge', [{ held: [held], organizations: ['GOV'] }]);
  fireEvent.click(screen.getByRole('button', { name: 'Correct' }));
  assert.equal(typeChoice().value, 'Badge Training', 'this system reads the code as its own type');
  assert.ok(offered().includes('Badge Training'));
});

test('a type read from another system’s code must be chosen again', async () => {
  await open('sys-plain', [{ held: [held], organizations: ['GOV'] }]);
  fireEvent.click(screen.getByRole('button', { name: 'Correct' }));
  assert.equal(typeChoice().value, '');
  assert.equal(
    (screen.getByRole('button', { name: 'Copy to Intake' }) as unknown as HTMLButtonElement)
      .disabled,
    true,
    'nothing is copied until a type is chosen'
  );
  assert.ok(!offered().includes('Badge Training'));
  assert.deepEqual(offered(), [
    'SAAR',
    'DoD Cyber Cert',
    'User Agreement',
    '8140 Cert Memo',
    'Privileged User Training Cert',
    'DTA Training'
  ]);
});

test('correcting the last held file still reports where it was copied', async () => {
  const requests = await open('sys-badge', [
    { held: [held], organizations: ['GOV'] },
    {
      held: [],
      organizations: ['GOV'],
      assigned: {
        filename: held.filename,
        sender: held.sender,
        receivedUtc: held.receivedUtc,
        organization: 'GOV'
      }
    }
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Correct' }));
  fireEvent.click(screen.getByRole('button', { name: 'Copy to Intake' }));
  for (let tries = 0; tries < 100 && !screen.queryByRole('status'); tries++)
    await act(async () => await new Promise(resolve => setTimeout(resolve, 5)));
  assert.equal(
    screen.getByRole('status').textContent,
    `Copied ${held.filename} to GOV intake. Start Daily Sync to review it.`
  );
  assert.ok(!screen.queryByRole('region', { name: 'Outlook Needs Attention' }), 'the list is gone');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].init?.method, 'POST');
});
