import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { UserRecord } from '../app/domain/tracker-models.ts';
import type { ReviewedSyncNewUser } from '../app/components/SyncIdentityReview.tsx';

// The new identities Sync found, rendered in a jsdom page as the Sync review window shows them: which can be
// applied, how a possible existing user is resolved, and what the operator can correct.

const { IdentityReviewWindow } = await import('./sync-identity-screens.tsx');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

function person(id: string, last: string, first: string, more: Partial<UserRecord> = {}) {
  return {
    id,
    systemId: 'system-1',
    organization: 'LM',
    affiliatedOrganizations: [],
    last,
    first,
    middle: '',
    email: `${first.toLowerCase()}.${last.toLowerCase()}@example.test`,
    disabled: false,
    roles: ['General'],
    privilegedUsernames: [],
    privilegedTypes: [],
    artifacts: [{ kind: 'SAAR', filename: `${last}_${first}_(LM)_GEN_SAAR_24AUG2026.pdf` }],
    ...more
  } as UserRecord;
}

function found(id: string, record: UserRecord, more: Partial<ReviewedSyncNewUser> = {}) {
  return { id, record, source: `${record.last}_SAAR.pdf`, included: true, ...more };
}

const existing = person('user-1', 'Brown', 'Jacob', { email: 'jacob.brown@example.test' });

function open(items: ReviewedSyncNewUser[], users: UserRecord[] = [existing]) {
  let latest = items;
  render(h(IdentityReviewWindow, { items, users, onItems: next => void (latest = next) }));
  return { items: () => latest };
}

const canApply = () => screen.getByLabelText('Can apply').textContent === 'yes';
const field = (label: string, index = 0) =>
  screen.getAllByLabelText(label)[index] as unknown as HTMLInputElement;
const text = () => document.body.textContent ?? '';

test('a new user read from a fillable SAAR is shown for review and can be applied', () => {
  open([found('new-1', person('new-1', 'Gray', 'Pat'))]);
  assert.equal(canApply(), true);
  assert.match(text(), /Include New User/);
  assert.match(text(), /Gray_SAAR\.pdf/);
  assert.match(
    text(),
    /Email read from the fillable SAAR · Role: General · 1 evidence file matched/
  );
  assert.equal(
    field('Official Email').readOnly,
    true,
    'an email read from the SAAR is not retyped'
  );
  assert.equal(field('Last Name').maxLength, 100);
  assert.equal(field('First Name').maxLength, 100);
  assert.equal(field('Organization').maxLength, 200);
});

test('a name or organization of only spaces cannot be applied', () => {
  for (const label of ['Last Name', 'First Name', 'Organization']) {
    open([found('new-1', person('new-1', 'Gray', 'Pat'))]);
    fireEvent.change(field(label), { target: { value: '   ' } });
    assert.equal(canApply(), false, label);
    cleanup();
  }
});

test('leaving a user out of the Sync skips their review', () => {
  const run = open([found('new-1', person('new-1', 'Gray', 'Pat', { last: ' ' }))]);
  assert.equal(canApply(), false);
  fireEvent.click(screen.getByRole('checkbox'));
  assert.equal(run.items()[0].included, false);
  assert.equal(canApply(), true);
});

test('a missing Official Email can be typed in, and a duplicate one is flagged', () => {
  const run = open([
    found('new-1', person('new-1', 'Gray', 'Pat', { email: '' }), { missingOfficialEmail: true }),
    found('new-2', person('new-2', 'Hale', 'Sam'))
  ]);
  const email = field('Official Email');
  assert.equal(email.readOnly, false);
  assert.equal(email.placeholder, 'Enter now or add from the User Record');
  assert.match(text(), /Official Email Missing — manual entry is required/);
  assert.equal(canApply(), false);

  fireEvent.change(email, { target: { value: 'Jacob.Brown@example.test' } });
  assert.equal(run.items()[0].record.email, 'Jacob.Brown@example.test');
  assert.match(
    text(),
    /This Official Email is already assigned to another selected or existing user\./
  );
  assert.equal(canApply(), false);

  fireEvent.change(email, { target: { value: 'sam.hale@example.test' } });
  assert.equal(
    document.querySelectorAll('.restore-warning').length,
    2,
    'both selected users sharing it are flagged'
  );
  assert.equal(canApply(), false);

  fireEvent.change(email, { target: { value: 'pat.gray@example.test' } });
  assert.equal(document.querySelectorAll('.restore-warning').length, 0);
  assert.match(text(), /Official Email was entered manually during Sync Review\./);
  assert.equal(canApply(), true);
});

test('a privileged user needs a Privileged Account Type, and typing keeps a trailing comma', () => {
  const run = open([found('new-1', person('new-1', 'Gray', 'Pat', { roles: ['Privileged'] }))]);
  assert.equal(canApply(), false);
  const types = screen.getByLabelText('Privileged Account Type') as unknown as HTMLInputElement;
  fireEvent.change(types, { target: { value: '_dev,' } });
  assert.equal(types.value, '_dev,', 'the comma stays while the next type is typed');
  assert.deepEqual(run.items()[0].record.privilegedTypes, ['DEV']);
  assert.equal(canApply(), true);
  fireEvent.change(types, { target: { value: '_dev, _sa' } });
  assert.deepEqual(run.items()[0].record.privilegedTypes, ['DEV', 'SA']);
  fireEvent.blur(types);
  assert.equal(types.value, '_DEV, _SA', 'the text is tidied when the field loses focus');
});

test('a possible existing user is never matched automatically', () => {
  const run = open([
    found('new-1', person('new-1', 'Brown', 'Jake', { email: 'jacob.brown@example.test' }), {
      possibleMatches: [{ userId: 'user-1', label: 'Brown, Jacob', reason: 'nickname', score: 0.9 }]
    })
  ]);
  assert.match(text(), /Include Identity Review/);
  assert.match(text(), /Nothing is matched automatically; an operator must choose\./);
  const choice = screen.getByLabelText(
    'Resolve possible existing user for Brown, Jake'
  ) as unknown as HTMLSelectElement;
  assert.deepEqual(
    [...choice.options].map(option => option.text),
    [
      'Select An Existing Profile Or Confirm A New User',
      'Brown, Jacob — nickname',
      'None Of These — Create A New User'
    ]
  );
  assert.equal(choice.value, '');
  assert.equal(canApply(), false, 'until the operator chooses');

  fireEvent.change(choice, { target: { value: 'match:user-1' } });
  assert.equal(run.items()[0].matchToUserId, 'user-1');
  assert.equal(run.items()[0].confirmedNewUser, false);
  assert.match(
    text(),
    /Matched User Profile: Brown, Jacob · LM · jacob\.brown@example\.test · Active/
  );
  assert.equal(
    document.querySelectorAll('.restore-warning').length,
    0,
    "the matched profile's own email is no duplicate"
  );
  assert.equal(canApply(), true);

  fireEvent.change(choice, { target: { value: 'new' } });
  assert.equal(run.items()[0].matchToUserId, undefined);
  assert.equal(run.items()[0].confirmedNewUser, true);
  assert.ok(!/Matched User Profile/.test(text()));
  assert.match(text(), /already assigned/, "a new user cannot take the existing profile's email");
  assert.equal(canApply(), false);
});

test('a matched profile without an email or no longer active says so', () => {
  open(
    [
      found('new-1', person('new-1', 'Brown', 'Jake'), {
        possibleMatches: [
          { userId: 'user-1', label: 'Brown, Jacob', reason: 'reversed', score: 1 }
        ],
        matchToUserId: 'user-1'
      })
    ],
    [{ ...existing, email: '', disabled: true }]
  );
  assert.match(
    text(),
    /Matched User Profile: Brown, Jacob · LM · Official Email Missing · Disabled/
  );
});

test('with nothing found the review says where SAARs needing correction are listed', () => {
  open([]);
  assert.match(
    text(),
    /No validated new identities were found\. SAARs requiring correction are listed only under Clean Up\./
  );
  assert.equal(canApply(), true);
});

test('a match to a profile that no longer exists cannot be applied', () => {
  open(
    [
      found('new-1', person('new-1', 'Brown', 'Jake'), {
        possibleMatches: [
          { userId: 'user-1', label: 'Brown, Jacob', reason: 'reversed', score: 1 }
        ],
        matchToUserId: 'user-1'
      })
    ],
    []
  );
  assert.equal(canApply(), false);
});

test('a possible existing user waits for the operator even when nothing else is wrong', () => {
  open([
    found('new-1', person('new-1', 'Brown', 'Jake'), {
      possibleMatches: [{ userId: 'user-1', label: 'Brown, Jacob', reason: 'nickname', score: 0.9 }]
    })
  ]);
  assert.equal(canApply(), false);
  fireEvent.change(screen.getByLabelText('Resolve possible existing user for Brown, Jake'), {
    target: { value: 'new' }
  });
  assert.equal(canApply(), true);
});
