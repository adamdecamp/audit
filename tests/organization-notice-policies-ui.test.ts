import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { OrganizationNoticePolicy } from '../app/domain/organization-notice-policy.ts';

// Direct User Email in Organization Contacts, rendered in a jsdom page: turning direct email off for an
// organization records its group emails, and a bad address is refused before anything is saved.

const { OrganizationNoticePolicies } =
  await import('../app/components/OrganizationNoticePolicies.tsx');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

function open(policies: OrganizationNoticePolicy[] = [], readOnly = false) {
  const saved: OrganizationNoticePolicy[][] = [];
  render(
    h(OrganizationNoticePolicies, {
      organizations: ['GOV', 'LM'],
      policies,
      readOnly,
      onSave: async next => void saved.push(next)
    })
  );
  return saved;
}
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 5)));

test('stopping direct email records the organization and its group emails', async () => {
  const saved = open();
  fireEvent.click(screen.getAllByRole('button', { name: 'Stop Direct Email' })[1]);
  fireEvent.change(screen.getByLabelText(/Group email for LM/), {
    target: { value: 'LM-Accounts@example.test; lm-security@example.test' }
  });
  fireEvent.click(screen.getAllByRole('button', { name: 'Stop Direct Email' }).at(-1)!);
  await settle();
  assert.equal(saved.length, 1);
  assert.equal(saved[0][0].organization, 'LM');
  assert.equal(saved[0][0].groupEmails.length, 2);
  assert.match(document.body.textContent ?? '', /LM users will not be emailed directly/);
});

test('an invalid group email is refused without saving', async () => {
  const saved = open();
  fireEvent.click(screen.getAllByRole('button', { name: 'Stop Direct Email' })[0]);
  fireEvent.change(screen.getByLabelText(/Group email for GOV/), {
    target: { value: 'not-an-address' }
  });
  fireEvent.click(screen.getAllByRole('button', { name: 'Stop Direct Email' }).at(-1)!);
  await settle();
  assert.equal(saved.length, 0);
  assert.ok(screen.getByRole('alert').textContent);
});

test('Read-Only shows the setting without any way to change it', () => {
  open([{ organization: 'GOV', groupEmails: ['gov@example.test'] }], true);
  assert.match(document.body.textContent ?? '', /Notices to gov@example\.test/);
  assert.equal(screen.queryAllByRole('button').length, 0);
});
