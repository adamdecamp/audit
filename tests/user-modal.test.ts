import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';
import { subscribeToNotifications, type AppNotification } from '../app/lib/notifications.ts';
import type {
  Artifact,
  ComplianceException,
  SystemRecord,
  UserRecord
} from '../app/domain/tracker-models.ts';
import type { PendingEvidenceMove } from '../app/domain/pending-evidence-moves.ts';

// The User Record window, rendered in a jsdom page with the page's confirmation box: changing privileges, recording
// exceptions, editing user information, and when the window closes after a stored update.

const { UserModal } = await import('../app/components/UserModal.tsx');
const { ConfirmationCenter } = await import('../app/components/ConfirmationCenter.tsx');
const { systemRoots } = await import('../app/services/storage-session.ts');
// Storage writes need a Full Access session.
(window as unknown as { __trackerSessionId: string }).__trackerSessionId = 'test-session';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

const atlas: SystemRecord = {
  id: 'system-1',
  name: 'Atlas',
  type: 'GSS',
  organization: 'LM',
  archived: false
};
const jacob: UserRecord = {
  id: 'user-1',
  systemId: 'system-1',
  organization: 'LM',
  affiliatedOrganizations: [],
  last: 'Brown',
  first: 'Jacob',
  middle: '',
  email: 'jacob.brown@example.com',
  disabled: false,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: []
};

type Saved = {
  user: UserRecord;
  action: string;
  uploaded?: Artifact[];
  moves?: PendingEvidenceMove[];
};

/** Opens the window for `user` on a mapped system and records what it saves, notifies, and closes. */
function open(
  options: {
    user?: UserRecord;
    save?: (saved: Saved) => Promise<void>;
    /** The record as the page stores it after preparing an Outlook draft. */
    notified?: (user: UserRecord) => UserRecord;
  } = {}
) {
  systemRoots().clear();
  systemRoots().set('system-1', asDirectoryHandle(new MemoryDirectory('SYSTEM')));
  const saves: Saved[] = [],
    edits: { user: UserRecord; input: Partial<UserRecord> }[] = [],
    notes: AppNotification[] = [];
  let closed = 0;
  const stop = subscribeToNotifications(note => void notes.push(note));
  afterEach(stop);
  const view = render(
    h(
      'div',
      null,
      h(ConfirmationCenter),
      h(UserModal, {
        user: options.user ?? jacob,
        system: atlas,
        organizations: ['LM'],
        onSave: async (user, action, uploaded, moves) => {
          const saved = { user, action, uploaded, moves };
          saves.push(saved);
          await options.save?.(saved);
        },
        onSaved: () => void closed++,
        onEditInfo: async (user, input) => {
          edits.push({ user, input });
          return { ...user, ...input };
        },
        onDelete: async () => undefined,
        onPreview: () => undefined,
        onPrepareNotification: async user => ({
          user: options.notified?.(user) ?? user,
          message: ''
        })
      })
    )
  );
  return { ...view, saves, edits, notes, closed: () => closed };
}

const settle = () => act(async () => undefined);
/** Waits for work that runs off the main thread, such as hashing a stored file, until `done` holds. */
async function until(done: () => unknown) {
  for (let waited = 0; !done() && waited < 5000; waited += 10)
    await act(() => new Promise(resolve => setTimeout(resolve, 10)));
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const field = (label: RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const type = (element: HTMLElement, value: string) =>
  fireEvent.change(element, { target: { value } });
const check = (label: RegExp) => fireEvent.click(screen.getByLabelText(label));

/** Starts a privilege change to the Privileged role with the given types and description. */
function modifyToPrivileged(types: string, description = 'Added DTA duties') {
  check(/Modify Privileges/);
  for (const role of screen
    .getAllByRole('group', { name: 'Access Roles' })[0]
    .querySelectorAll('input'))
    if (role.checked !== (role.parentElement?.textContent === 'Privileged')) fireEvent.click(role);
  type(field(/^Privileged User Type\(s\)/), types);
  type(field(/^Change Description/), description);
}

/** Uses the documented override in place of an updated SAAR. */
function overrideSaar(reason = 'SAAR approved by email; signed copy follows.') {
  check(/Override Updated SAAR Requirement/);
  type(field(/^Override Justification/), reason);
}

/** Submits and accepts the confirmation box. */
async function submitAndConfirm() {
  fireEvent.click(button('Submit'));
  await settle();
  fireEvent.click(button('Apply Verified Change'));
  await settle();
}

test('a privilege change takes operator-entered Privileged User Types, with or without the underscore', async () => {
  const run = open();
  modifyToPrivileged('admin, _dta');
  assert.match(
    field(/^Privileged User Type\(s\)/).closest('label')!.textContent!,
    /A leading underscore is optional/
  );
  assert.doesNotMatch(document.body.textContent!, /Privileged Username|Derived PRIV User Type/);
  overrideSaar();
  await submitAndConfirm();
  assert.equal(run.saves.length, 1);
  assert.deepEqual(run.saves[0].user.roles, ['Privileged']);
  assert.deepEqual(run.saves[0].user.privilegedTypes, ['ADMIN', 'DTA']);
  assert.match(run.saves[0].action, /changed roles from General to Privileged/);
  assert.match(run.saves[0].action, /changed Privileged User Types from none to ADMIN, DTA/);
  assert.doesNotMatch(run.saves[0].action, /privileged usernames/);
});

test('Submit waits for a description and valid Privileged User Types', () => {
  open();
  modifyToPrivileged('dta', '');
  overrideSaar();
  const submit = button('Submit') as HTMLButtonElement;
  assert.equal(submit.disabled, true, 'a privilege change needs a description');
  type(field(/^Change Description/), 'Added DTA duties');
  assert.equal(submit.disabled, false);
  type(field(/^Privileged User Type\(s\)/), '');
  assert.equal(submit.disabled, true, 'a Privileged role needs a type');
});

test('Submit says what it is waiting for, and steps aside while the user information is edited', () => {
  open();
  assert.match(
    document.querySelector('.dialog-footer')?.textContent ?? '',
    /Nothing to submit yet\./
  );
  fireEvent.click(button('Edit User Information'));
  assert.equal(screen.queryByRole('button', { name: 'Submit' }), null);
  assert.ok(button('Save User Information'));
  fireEvent.click(button('Cancel Edit'));
  assert.ok(button('Submit'));
});

test('a user who already held the Privileged role is not asked for evidence again', () => {
  open({ user: { ...jacob, roles: ['Privileged'], privilegedTypes: ['DTA'] } });
  modifyToPrivileged('dta');
  assert.ok(!screen.queryByText(/will remain Missing/));
});

test('a stored update says so and closes the window', async () => {
  const run = open();
  modifyToPrivileged('dta');
  overrideSaar();
  await submitAndConfirm();
  assert.equal(run.closed(), 1);
  assert.equal(run.notes.at(-1)?.title, 'User Record Saved');
  assert.match(run.notes.at(-1)?.message ?? '', /^Brown, Jacob was updated and saved\. Details: /);
});

test('a failed update leaves the window open with its entries', async () => {
  const run = open({
    save: async () => {
      throw new Error('The shared drive is not reachable.');
    }
  });
  const quiet = console.error;
  console.error = () => undefined;
  try {
    modifyToPrivileged('dta');
    overrideSaar();
    await submitAndConfirm();
  } finally {
    console.error = quiet;
  }
  assert.equal(run.closed(), 0);
  assert.equal(field(/^Privileged User Type\(s\)/).value, 'dta');
  assert.notEqual(run.notes.at(-1)?.title, 'User Record Saved');
});

test('newly required evidence may stay Missing and is recorded as left Missing', async () => {
  const run = open();
  modifyToPrivileged('dta');
  const hint = screen.getByText(/will remain Missing and will\s+not block this account upgrade/);
  const kinds = /\(([^)]*)\)/.exec(hint.textContent!)![1].split(', ');
  assert.ok(kinds.length > 0, 'the Privileged role brings evidence the General role did not need');
  overrideSaar();
  await submitAndConfirm();
  assert.match(
    run.saves[0].action,
    new RegExp(`left newly required evidence Missing: ${kinds.join(', ')}`)
  );
});

/** Records an exception for the chosen artifact through the form. */
async function recordException(artifact: string, approver: string, reason: string) {
  const form = screen.getByRole('button', { name: 'Record Exception' }).closest('div')!;
  const pick = within(form).getByLabelText(/^Artifact/) as unknown as HTMLSelectElement;
  fireEvent.change(pick, {
    target: { value: [...pick.options].find(option => option.text === artifact)!.value }
  });
  type(within(form).getByLabelText(/^Approver/), approver);
  type(within(form).getByLabelText(/^Justification/), reason);
  fireEvent.click(button('Record Exception'));
  await settle();
}

test('exceptions recorded one after another accumulate on the record', async () => {
  const run = open();
  await recordException('SAAR', 'ISSM Lee', 'Signature pending travel.');
  await recordException('User Agreement', 'ISSM Lee', 'Form revision in progress.');
  assert.equal(run.saves.length, 2);
  assert.deepEqual(
    run.saves[1].user.exceptions?.map(item => [item.artifact, item.approvedBy, item.reason]),
    [
      ['SAAR', 'ISSM Lee', 'Signature pending travel.'],
      ['User Agreement', 'ISSM Lee', 'Form revision in progress.']
    ]
  );
  assert.match(run.saves[1].action, /^APPROVE COMPLIANCE EXCEPTION: Brown, Jacob; User Agreement;/);
  assert.equal(run.closed(), 0, 'an exception is a step within the review');
});

test('newly required evidence under an active exception is not asked for', async () => {
  const probe = open();
  modifyToPrivileged('dta');
  const kinds = /\(([^)]*)\)/
    .exec(screen.getByText(/will remain Missing/).textContent!)![1]
    .split(', ');
  probe.unmount();
  const exception: ComplianceException = {
    id: 'exception-1',
    artifact: kinds[0],
    reason: 'Training scheduled.',
    approvedBy: 'ISSM Lee',
    createdAt: '2026-12-01T00:00:00.000Z',
    createdBy: 'Operator',
    expiresOn: '2099-01-01'
  };
  const run = open({ user: { ...jacob, exceptions: [exception] } });
  modifyToPrivileged('dta');
  const remaining = kinds.slice(1);
  if (remaining.length)
    assert.match(
      screen.getByText(/will remain Missing/).textContent!,
      new RegExp(`\\(${remaining.join(', ')}\\)`)
    );
  else assert.ok(!screen.queryByText(/will remain Missing/));
  overrideSaar();
  await submitAndConfirm();
  assert.doesNotMatch(run.saves[0].action, new RegExp(`Missing: .*${kinds[0]}`));
});

test('saving the user information closes the window only when nothing else is pending in it', async () => {
  const run = open();
  fireEvent.click(button('Edit User Information'));
  type(field(/^Last Name/), 'Browne');
  fireEvent.click(button('Save User Information'));
  await settle();
  assert.equal(run.edits[0].input.last, 'Browne');
  assert.equal(run.closed(), 1);
  cleanup();
  for (const pending of [
    () => check(/Modify Privileges/),
    () => check(/Disable User/),
    () => type(screen.getAllByLabelText(/^Approver/)[0], 'ISSM Lee'),
    () => type(screen.getAllByLabelText(/^Justification/)[0], 'Pending travel.'),
    () => check(/Delete User/)
  ]) {
    const other = open();
    pending();
    fireEvent.click(button('Edit User Information'));
    type(field(/^Last Name/), 'Browne');
    fireEvent.click(button('Save User Information'));
    await settle();
    assert.equal(other.edits.length, 1);
    assert.equal(other.closed(), 0, 'the window stays open over entries not yet stored');
    cleanup();
  }
});

test('revoking one exception keeps the others, including one recorded in this window', async () => {
  const saar: ComplianceException = {
    id: 'exception-saar',
    artifact: 'SAAR',
    reason: 'Signature pending travel.',
    approvedBy: 'ISSM Lee',
    createdAt: '2026-12-01T00:00:00.000Z',
    createdBy: 'Operator',
    expiresOn: '2099-01-01'
  };
  const run = open({ user: { ...jacob, exceptions: [saar] } });
  await recordException('User Agreement', 'ISSM Lee', 'Form revision in progress.');
  const saarEntry = screen
    .getAllByRole('button', { name: 'Revoke' })
    .find(item => item.closest('article')!.textContent!.includes('SAAR'))!;
  fireEvent.click(saarEntry);
  await settle();
  const revoked = run.saves.at(-1)!;
  assert.match(
    revoked.action,
    /^REVOKE COMPLIANCE EXCEPTION: Brown, Jacob; SAAR; exception exception-saar/
  );
  assert.deepEqual(
    revoked.user.exceptions?.map(item => [item.artifact, !!item.revokedAt]),
    [
      ['SAAR', true],
      ['User Agreement', false]
    ]
  );
});

test('preparing an Outlook draft keeps the window open', async () => {
  const run = open();
  fireEvent.click(button(/^Prepare Outlook Draft/));
  await settle();
  assert.equal(run.closed(), 0);
});

// A privilege change stays pending until Submit stores it with its confirmation. The window's other actions
// store the record with the roles as stored, and leave the pending change in the form.
const pendingAccess = () => [
  [...screen.getAllByRole('group', { name: 'Access Roles' })[0].querySelectorAll('input')]
    .filter(role => role.checked)
    .map(role => role.parentElement?.textContent)
    .join(', '),
  field(/^Privileged User Type\(s\)/).value
];

test('recording an exception does not store a pending privilege change', async () => {
  const run = open();
  modifyToPrivileged('dta');
  await recordException('SAAR', 'ISSM Lee', 'Signature pending travel.');
  assert.deepEqual(run.saves[0].user.roles, ['General']);
  assert.deepEqual(run.saves[0].user.privilegedTypes, []);
  assert.deepEqual(pendingAccess(), ['Privileged', 'dta'], 'the change is still in the form');
  overrideSaar();
  await submitAndConfirm();
  const submitted = run.saves.at(-1)!;
  assert.deepEqual(submitted.user.roles, ['Privileged']);
  assert.deepEqual(submitted.user.privilegedTypes, ['DTA']);
  assert.deepEqual(
    submitted.user.exceptions?.map(item => item.artifact),
    ['SAAR'],
    'Submit keeps the exception'
  );
  assert.match(submitted.action, /roles from General to Privileged/);
});

test('revoking an exception does not store a pending privilege change', async () => {
  const run = open({ user: { ...jacob, exceptions: [exceptionFor('SAAR')] } });
  modifyToPrivileged('dta');
  fireEvent.click(button('Revoke'));
  await settle();
  assert.deepEqual(run.saves[0].user.roles, ['General']);
  assert.deepEqual(run.saves[0].user.privilegedTypes, []);
  assert.deepEqual(pendingAccess(), ['Privileged', 'dta']);
});

test('saving the user information keeps a pending privilege change for Submit', async () => {
  const run = open();
  modifyToPrivileged('dta');
  fireEvent.click(button('Edit User Information'));
  type(field(/^Last Name/), 'Browne');
  fireEvent.click(button('Save User Information'));
  await settle();
  assert.deepEqual(pendingAccess(), ['Privileged', 'dta']);
  overrideSaar();
  await submitAndConfirm();
  const submitted = run.saves.at(-1)!;
  assert.equal(submitted.user.last, 'Browne');
  assert.deepEqual(submitted.user.roles, ['Privileged']);
  assert.deepEqual(submitted.user.privilegedTypes, ['DTA']);
  assert.match(submitted.action, /roles from General to Privileged/);
});

test('preparing an Outlook draft keeps a pending privilege change in the form', async () => {
  open({ notified: user => ({ ...user, roles: jacob.roles, privilegedTypes: [] }) });
  modifyToPrivileged('dta');
  fireEvent.click(button(/^Prepare Outlook Draft/));
  await settle();
  assert.deepEqual(pendingAccess(), ['Privileged', 'dta']);
});

test('clearing Modify Privileges discards the change, so a later Submit does not store it', async () => {
  const run = open();
  modifyToPrivileged('dta');
  check(/Modify Privileges/);
  check(/Disable User/);
  overrideSaar();
  await submitAndConfirm();
  const submitted = run.saves.at(-1)!;
  assert.equal(submitted.user.disabled, true);
  assert.deepEqual(submitted.user.roles, ['General']);
  assert.deepEqual(submitted.user.privilegedTypes, []);
  check(/Modify Privileges/);
  assert.deepEqual(pendingAccess(), ['General', ''], 'reopening shows the roles as stored');
});

const pdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

/** Drops a file on the upload box with the given label, as the operator would. */
async function drop(label: string, name: string) {
  const box = screen.getByRole('group', { name: `${label} Upload` });
  fireEvent.drop(box, { dataTransfer: { files: [new File([pdf], name)] } });
  await until(() => within(box).queryByText(/Document Renamer validated/));
  return box;
}

test('a dropped file is validated and named by the Document Renamer before it is stored', async () => {
  const run = open();
  const box = await drop('SAAR', 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf');
  assert.match(box.textContent!, /Ready/);
  assert.match(box.textContent!, /It will be stored as .*SAAR.*\.pdf/);
  fireEvent.click(button('Submit'));
  await settle();
  await until(() => run.saves.length);
  assert.equal(run.saves.length, 1);
  assert.equal(run.saves[0].uploaded?.length, 1);
  assert.match(run.saves[0].action, /updated SAAR/);
});

test('saving the user information leaves the window open over a file not yet submitted', async () => {
  const run = open();
  await drop('SAAR', 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf');
  fireEvent.click(button('Edit User Information'));
  type(field(/^Last Name/), 'Browne');
  fireEvent.click(button('Save User Information'));
  await settle();
  assert.equal(run.edits.length, 1);
  assert.equal(run.closed(), 0);
});

test('an updated SAAR replaces the override and is named as the disabled SAAR', async () => {
  const run = open();
  check(/Disable User/);
  overrideSaar();
  const box = await drop('Updated SAAR', 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf');
  assert.match(box.textContent!, /Ready/);
  assert.match(box.textContent!, /It will be stored as .*DISABLED.*\.pdf/);
  assert.ok(
    !screen.queryByLabelText(/Override Updated SAAR Requirement/),
    'no override is needed now'
  );
  fireEvent.click(button('Submit'));
  await settle();
  const confirmation = screen
    .getByRole('button', { name: 'Apply Verified Change' })
    .closest('[role="dialog"]')!;
  assert.match(confirmation.textContent!, /No evidence override selected/);
  fireEvent.click(button('Apply Verified Change'));
  await until(() => run.saves.length);
  assert.equal(run.saves[0].uploaded?.[0].kind, 'SAAR');
  assert.match(
    run.saves[0].uploaded![0].filename,
    /DISABLED/,
    'stored under the disabled name now'
  );
  assert.match(run.saves[0].action, /disabled user(?! without)/);
  assert.deepEqual(
    run.saves[0].moves?.map(move => move.work),
    ['archive-user'],
    'the other files wait for Session Commit'
  );
});

test('disabling queues the user’s evidence files for the organization Archive at Session Commit', async () => {
  const run = open();
  check(/Disable User/);
  overrideSaar();
  await submitAndConfirm();
  await until(() => run.saves.length);
  const [saved] = run.saves;
  assert.equal(saved.user.disabled, true);
  assert.deepEqual(saved.uploaded, []);
  assert.deepEqual(
    saved.moves?.map(move => [move.work, move.userId, move.userLabel]),
    [['archive-user', 'user-1', 'Brown, Jacob']]
  );
  assert.match(saved.action, /queued its evidence files for the organization Archive/);
});

/** Re-enables a disabled user under the documented reactivation override. */
function reenableWithOverride() {
  check(/Re-enable User/);
  check(/Override Reactivation Evidence Requirement/);
  type(field(/^Override Justification/), 'Authorized return from extended leave.');
}

test('re-enabling without a new SAAR queues the newest disabled SAAR to return at Session Commit', async () => {
  const run = open({ user: { ...jacob, disabled: true } });
  reenableWithOverride();
  await submitAndConfirm();
  await until(() => run.saves.length);
  const [saved] = run.saves;
  assert.equal(saved.user.disabled, false);
  assert.deepEqual(
    saved.moves?.map(move => [move.work, move.userId]),
    [['restore-saar', 'user-1']]
  );
  assert.match(saved.action, /queued the disabled SAAR to return to the active SAAR folder/);
});

test('re-enabling with a new SAAR stores it and restores no disabled SAAR', async () => {
  const run = open({ user: { ...jacob, disabled: true } });
  check(/Re-enable User/);
  await drop('SAAR', 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf');
  check(/Override Reactivation Evidence Requirement/);
  type(field(/^Override Justification/), 'Other evidence follows.');
  await submitAndConfirm();
  await until(() => run.saves.length);
  const [saved] = run.saves;
  assert.equal(saved.uploaded?.[0].kind, 'SAAR');
  assert.deepEqual(saved.moves, []);
  assert.doesNotMatch(saved.action, /queued the disabled SAAR/);
});

test('a file that is not valid evidence is refused with a warning, not an error report', async () => {
  const run = open();
  const box = screen.getByRole('group', { name: 'SAAR Upload' });
  fireEvent.drop(box, {
    dataTransfer: { files: [new File(['not a PDF'], 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf')] }
  });
  await until(() => run.notes.length);
  assert.deepEqual(
    run.notes.map(note => [note.kind, note.title]),
    [['warning', 'Check the Selected File']]
  );
  assert.doesNotMatch(box.textContent!, /Ready/);
});

test('a system that requires a signed User Agreement refuses an unsigned one when it is chosen', async () => {
  const { registerSystemRequirementPolicies } = await import('../app/domain/user-requirements.ts');
  const { defaultRequirementPolicy } = await import('../app/domain/requirement-policy.ts');
  const shown = (label: string) => `${label} Rules`;
  registerSystemRequirementPolicies([
    {
      ...atlas,
      requirementPolicy: {
        ...defaultRequirementPolicy,
        requirements: defaultRequirementPolicy.requirements.map(item =>
          item.kind === 'User Agreement' ? { ...item, signatureRequired: true } : item
        ),
        typeLabels: [{ kind: 'User Agreement', label: shown('Behavior') }]
      }
    }
  ]);
  try {
    const run = open();
    const box = screen.getByRole('group', { name: 'Behavior Rules Upload' });
    fireEvent.drop(box, {
      dataTransfer: { files: [new File([pdf], 'Brown_Jacob_(LM)_User_Agreement_08JAN2026.pdf')] }
    });
    await until(() => run.notes.length);
    assert.deepEqual(
      run.notes.map(note => [note.kind, note.title]),
      [['warning', 'Check the Selected File']]
    );
    assert.match(
      run.notes[0].message,
      /requires Behavior Rules evidence to carry a digital signature/,
      'the message names the type the way the system shows it'
    );
    assert.doesNotMatch(box.textContent!, /Ready/);
  } finally {
    registerSystemRequirementPolicies([]);
  }
  // Without the setting, the same file is accepted.
  cleanup();
  const run = open();
  await drop('User Agreement', 'Brown_Jacob_(LM)_User_Agreement_08JAN2026.pdf');
  assert.equal(run.notes.length, 0);
});

const exceptionFor = (artifact: string): ComplianceException => ({
  id: `exception-${artifact}`,
  artifact,
  reason: 'Pending.',
  approvedBy: 'ISSM Lee',
  createdAt: '2026-12-01T00:00:00.000Z',
  createdBy: 'Operator',
  expiresOn: '2099-01-01'
});
const currentArtifact = (kind: string): Artifact => ({
  kind,
  filename: `Brown_Jacob_(LM)_GEN_${kind.replaceAll(' ', '')}_01DEC2026.pdf`
});

test('with nothing left to except, the form says whether that is because of exceptions or current evidence', () => {
  const kinds = ['SAAR', 'DoD Cyber Cert', 'User Agreement'];
  open({ user: { ...jacob, exceptions: kinds.map(exceptionFor) } });
  assert.ok(!screen.queryByRole('button', { name: 'Record Exception' }));
  assert.ok(
    screen.getByText('Every required item that is not current already has an active exception.')
  );
  cleanup();
  open({ user: { ...jacob, artifacts: kinds.map(currentArtifact) } });
  assert.ok(
    screen.getByText('All required artifacts are current; no exception is available to record.')
  );
  cleanup();
  open({ user: { ...jacob, exceptions: [exceptionFor('SAAR')] } });
  const choices = (screen.getByLabelText(/^Artifact/) as unknown as HTMLSelectElement).options;
  assert.deepEqual(
    [...choices].map(option => option.text),
    ['DoD Cyber Cert', 'User Agreement'],
    'an item with an active exception is not offered again'
  );
});

test('an exception can last at most one year', async () => {
  const run = open();
  const expires = screen.getByLabelText(/^Expiration/) as HTMLInputElement;
  const [year, month, day] = expires.min.split('-').map(Number),
    isoDay = (date: Date) => date.toISOString().slice(0, 10);
  assert.equal(expires.max, isoDay(new Date(Date.UTC(year + 1, month - 1, day))));
  type(expires, isoDay(new Date(Date.UTC(year + 1, month - 1, day + 1))));
  await recordException('SAAR', 'ISSM Lee', 'Pending travel.');
  assert.equal(run.saves.length, 0);
  assert.equal(run.notes.at(-1)?.title, 'Exception Too Long');
  type(expires, expires.max);
  await recordException('SAAR', 'ISSM Lee', 'Pending travel.');
  assert.equal(run.saves.length, 1);
  assert.equal(run.saves[0].user.exceptions?.[0].expiresOn, expires.max);
});

test('saving the user information or an exception clears only those entries from the closing question', async () => {
  const { AccessibleModal } = await import('../app/components/AccessibleModal.tsx');
  const { dispatchTrusted } = await import('./dom.ts');
  systemRoots().clear();
  systemRoots().set('system-1', asDirectoryHandle(new MemoryDirectory('SYSTEM')));
  let closed = 0;
  render(
    h(AccessibleModal, {
      label: 'User Record',
      onClose: () => void closed++,
      children: h(UserModal, {
        user: jacob,
        system: atlas,
        organizations: ['LM'],
        onSave: async () => undefined,
        onSaved: () => undefined,
        onEditInfo: async (user, input) => ({ ...user, ...input }),
        onDelete: async () => undefined,
        onPreview: () => undefined,
        onPrepareNotification: async user => ({ user, message: '' })
      })
    })
  );
  const enter = (element: HTMLElement, value: string) => {
    type(element, value);
    dispatchTrusted(element, new window.Event('input', { bubbles: true }));
  };
  const asked: string[] = [];
  window.confirm = message => {
    asked.push(String(message));
    return false;
  };
  fireEvent.click(button('Edit User Information'));
  enter(field(/^Last Name/), 'Browne');
  enter(field(/^Approver/), 'ISSM Lee');
  enter(field(/^Justification/), 'Pending travel.');
  fireEvent.click(button('Save User Information'));
  await settle();
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(asked.length, 1, 'the exception entries are still unsaved');
  fireEvent.click(button('Record Exception'));
  await settle();
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(asked.length, 1, 'nothing unsaved is left');
  assert.equal(closed, 1);
});

test('the stored name of an updated SAAR follows the privileged type as it is edited', async () => {
  open();
  modifyToPrivileged('Domain Admin');
  const box = await drop('Updated SAAR', 'Brown_Jacob_(LM)_PRIV_DOMAIN-ADMIN_SAAR_24AUG2026.pdf');
  assert.match(box.textContent!, /It will be stored as Brown_Jacob_\(LM\)_PRIV_DOMAIN-ADMIN_SAAR_/);
  assert.equal(within(box).queryByRole('alert'), null, 'the filename and the stored type agree');
  type(field(/^Privileged User Type\(s\)/), 'SA, Domain Admin');
  assert.match(box.textContent!, /It will be stored as Brown_Jacob_\(LM\)_PRIV_SA_SAAR_/);
  assert.match(
    within(box).getByRole('alert').textContent!,
    /filename says PRIV_DOMAIN-ADMIN, but it will be stored as PRIV_SA/
  );
});
