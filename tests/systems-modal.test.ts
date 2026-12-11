import { dispatchTrusted } from './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { SystemRecord, UserRecord } from '../app/domain/tracker-models.ts';
import type { RequirementPolicy } from '../app/domain/requirement-policy.ts';

// The Manage Systems window, rendered in a jsdom page inside the shared window with the page's confirmation box:
// adding, editing, archiving, and deleting system registrations, and editing a system's evidence requirements.

const { SystemsModal } = await import('../app/components/SystemsModal.tsx');
const { AccessibleModal } = await import('../app/components/AccessibleModal.tsx');
const { ConfirmationCenter } = await import('../app/components/ConfirmationCenter.tsx');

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
const borealis: SystemRecord = {
  id: 'system-2',
  name: 'Borealis',
  type: 'Enclave',
  organization: 'NG',
  archived: false
};

type Users = Pick<UserRecord, 'systemId' | 'artifacts'>[];

/** Opens the window over `systems` and records what it adds, edits, and deletes, and the closing questions. */
function open(
  options: {
    systems?: SystemRecord[];
    users?: Users;
    edit?: (system: SystemRecord) => Promise<boolean | void>;
  } = {}
) {
  const added: SystemRecord[][] = [],
    edits: SystemRecord[] = [],
    deletes: string[] = [],
    asked: string[] = [];
  window.confirm = message => {
    asked.push(String(message));
    return false;
  };
  const view = render(
    h(
      'div',
      null,
      h(ConfirmationCenter),
      h(AccessibleModal, {
        label: 'Manage Systems',
        onClose: () => undefined,
        children: h(SystemsModal, {
          systems: options.systems ?? [atlas],
          users: options.users ?? [],
          setSystems: systems => void added.push(systems),
          folderNames: { 'system-1': 'ATLAS' },
          activeSystemId: 'system-1',
          onMap: () => undefined,
          onEdit: async system => {
            edits.push(system);
            return options.edit?.(system);
          },
          onDelete: async id => void deletes.push(id)
        })
      })
    )
  );
  return { ...view, added, edits, deletes, asked };
}

const settle = () => act(async () => undefined);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
/** Types into a field as the operator does, so the window counts it as an entry. */
function enter(element: HTMLElement, value: string) {
  fireEvent.change(element, { target: { value } });
  dispatchTrusted(element, new window.Event('input', { bubbles: true }));
}
const escape = () => fireEvent.keyDown(document, { key: 'Escape' });
const message = () => document.querySelector('.renamer-message')?.textContent ?? '';

test('a new system is added with its fields trimmed, and the form clears', () => {
  const run = open();
  const add = button('Add System') as HTMLButtonElement;
  enter(screen.getByLabelText('System Name'), '  Cobalt  ');
  assert.equal(add.disabled, true, 'a system needs a name and a type');
  enter(screen.getByLabelText('System Type'), ' Cloud ');
  enter(screen.getByLabelText('System Organization'), ' LM ');
  assert.equal(add.disabled, false);
  fireEvent.click(add);
  assert.equal(run.added.length, 1);
  const [first, added] = run.added[0];
  assert.deepEqual(first, atlas);
  assert.deepEqual(
    { ...added, id: undefined },
    { id: undefined, name: 'Cobalt', type: 'Cloud', organization: 'LM', archived: false }
  );
  assert.equal((screen.getByLabelText('System Name') as HTMLInputElement).value, '');
  escape();
  assert.deepEqual(run.asked, [], 'the added system is not an unsaved entry');
});

test('a system name already in use, in any case or spacing, is refused', () => {
  const run = open();
  enter(screen.getByLabelText('System Name'), ' atlas ');
  enter(screen.getByLabelText('System Type'), 'GSS');
  fireEvent.click(button('Add System'));
  assert.equal(run.added.length, 0);
  assert.match(message(), /^An information system named Atlas already exists\./);
});

test('editing starts from the saved values and saves the changed registration', async () => {
  const run = open({ systems: [{ ...atlas, timeZone: 'America/Denver' }] });
  fireEvent.click(button('Edit'));
  const zone = screen.getByLabelText(/^Time Zone/) as unknown as HTMLSelectElement;
  assert.equal(zone.value, 'America/Denver');
  assert.ok(
    ![...zone.options].some(option => option.value === ''),
    'a set time zone cannot be unset'
  );
  const form = button('Save Changes').closest('.system-edit') as HTMLElement;
  enter(within(form).getByLabelText(/^System Name/), 'Atlas Prime');
  await act(async () => fireEvent.click(button('Save Changes')));
  assert.equal(run.edits.length, 1);
  assert.equal(run.edits[0].name, 'Atlas Prime');
  assert.equal(run.edits[0].timeZone, 'America/Denver');
  assert.equal(message(), 'Atlas Prime was updated.');
  escape();
  assert.deepEqual(run.asked, [], 'the saved edit is not an unsaved entry');
});

test('a system without a time zone can keep it unset', async () => {
  const run = open();
  fireEvent.click(button('Edit'));
  const zone = screen.getByLabelText(/^Time Zone/) as unknown as HTMLSelectElement;
  assert.equal(zone.value, '');
  assert.equal(zone.options[0].text, 'Not Set (using each computer’s time zone)');
  await act(async () => fireEvent.click(button('Save Changes')));
  assert.equal(run.edits[0].timeZone, undefined);
});

test('saving an edit that changes nothing says so', async () => {
  open({ edit: async () => false });
  fireEvent.click(button('Edit'));
  await act(async () => fireEvent.click(button('Save Changes')));
  assert.equal(message(), 'Atlas has no changes to save.');
});

test('a requirement that cannot be saved is explained, and editing it clears the explanation', async () => {
  const run = open();
  fireEvent.click(button('Edit'));
  fireEvent.change(screen.getByLabelText('SAAR Renew Every (months)'), {
    target: { value: '999' }
  });
  await act(async () => fireEvent.click(button('Save Changes')));
  assert.equal(run.edits.length, 0);
  const alert = screen.getByRole('alert');
  assert.match(alert.textContent!, /^SAAR: enter a renewal period/);
  // The form is taller than the window, so the reason sits beside Save Changes rather than at the top.
  assert.ok(alert.nextElementSibling?.contains(button('Save Changes')));
  fireEvent.change(screen.getByLabelText('SAAR Renew Every (months)'), { target: { value: '12' } });
  assert.ok(!screen.queryByRole('alert'));
});

/** Adds a custom evidence type in the open edit form. */
function addCustomType(name: string, code: string) {
  fireEvent.click(button('Add Evidence Type'));
  enter(screen.getByLabelText('New Evidence Type Evidence Type Name'), name);
  enter(screen.getByLabelText(`${name} Filename Code`), code);
}

/** A requirement policy with one saved custom evidence type, made through the editor. */
async function policyWith(name: string, code: string) {
  const run = open();
  fireEvent.click(button('Edit'));
  addCustomType(name, code);
  await act(async () => fireEvent.click(button('Save Changes')));
  cleanup();
  const policy = run.edits[0].requirementPolicy;
  assert.ok(policy?.customTypes?.length, 'the custom type was saved');
  return policy as RequirementPolicy;
}

test('a custom type whose code already means another type in another system is refused', async () => {
  const badges = await policyWith('Badge Training', 'Badge_Training');
  const run = open({ systems: [atlas, { ...borealis, requirementPolicy: badges }] });
  fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
  addCustomType('Badge Refresher', 'Badge_Training');
  await act(async () => fireEvent.click(button('Save Changes')));
  assert.equal(run.edits.length, 0);
  assert.match(
    screen.getByRole('alert').textContent!,
    /The filename code Badge_Training already means Badge Training in Borealis\./
  );
});

test('systems whose custom types already clash are flagged', async () => {
  const badges = await policyWith('Badge Training', 'Badge_Training'),
    refresher = await policyWith('Badge Refresher', 'Badge_Training');
  open({
    systems: [
      { ...atlas, requirementPolicy: badges },
      { ...borealis, requirementPolicy: refresher }
    ]
  });
  assert.match(
    screen.getByRole('alert').textContent!,
    /Custom evidence types clash between systems\./
  );
  cleanup();
  open({ systems: [{ ...atlas, requirementPolicy: badges }, borealis] });
  assert.ok(!screen.queryByRole('alert'));
});

test('removing a saved custom type first says how much stored evidence stops counting', async () => {
  const badges = await policyWith('Badge Training', 'Badge_Training'),
    filed = { kind: 'Badge Training', filename: 'Brown_Jacob_(LM)_Badge_Training_01DEC2026.pdf' };
  const users: Users = [
    { systemId: 'system-1', artifacts: [filed] },
    { systemId: 'system-1', artifacts: [] },
    { systemId: 'system-2', artifacts: [filed] }
  ];
  const run = open({ systems: [{ ...atlas, requirementPolicy: badges }], users });
  fireEvent.click(button('Edit'));
  fireEvent.click(button('Remove Badge Training'));
  fireEvent.click(button('Save Changes'));
  await settle();
  const dialog = button('Remove and Save').closest('[role="dialog"]') as HTMLElement;
  assert.match(dialog.textContent!, /Remove Badge Training from Atlas\?/);
  assert.match(
    dialog.textContent!,
    /Badge Training \(filename code Badge_Training\): 1 user with evidence filed under it/
  );
  assert.match(
    dialog.textContent!,
    /Adding the type back with the same name and filename code makes that evidence count again\./
  );
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await settle();
  assert.equal(run.edits.length, 0, 'nothing is saved without the confirmation');
  fireEvent.click(button('Save Changes'));
  await settle();
  fireEvent.click(button('Remove and Save'));
  await settle();
  assert.equal(run.edits.length, 1);
  assert.deepEqual(run.edits[0].requirementPolicy?.customTypes ?? [], []);
});

test('deleting a registration is confirmed first and keeps the shared folder', async () => {
  const run = open();
  fireEvent.click(button('Delete System'));
  await settle();
  const dialog = button('Delete System Registration').closest('[role="dialog"]') as HTMLElement;
  assert.match(dialog.textContent!, /Delete Atlas\?/);
  assert.match(
    dialog.textContent!,
    /Shared evidence, backups, and the mapped database remain available for recovery\./
  );
  assert.match(dialog.textContent!, /Folder status: Mapped/);
  fireEvent.click(button('Delete System Registration'));
  await settle();
  assert.deepEqual(run.deletes, ['system-1']);
  assert.equal(message(), 'Atlas was removed. Its shared-folder data was retained.');
});

test('a system can start from the NNSA preset and saves it as filled in', async () => {
  const { nnsaRequirementPolicy } = await import('../app/domain/requirement-policy-presets.ts');
  const run = open();
  fireEvent.click(button('Edit'));
  assert.equal((button('Fill In These Rules') as HTMLButtonElement).disabled, true);
  fireEvent.change(screen.getByLabelText('Start From'), {
    target: { value: 'NNSA or DOE Classified System' }
  });
  fireEvent.click(button('Fill In These Rules'));
  assert.equal(
    (screen.getByLabelText('SAAR Shown As') as unknown as HTMLInputElement).value,
    'Access Request'
  );
  assert.equal(
    (screen.getByLabelText('8140 Cert Memo Required For') as unknown as HTMLSelectElement).value,
    'Not Required'
  );
  await act(async () => fireEvent.click(button('Save Changes')));
  assert.equal(run.edits.length, 1);
  assert.deepEqual(run.edits[0].requirementPolicy, nnsaRequirementPolicy);
});

test('a system can copy another system’s saved rules', async () => {
  const badges = await policyWith('Badge Training', 'Badge_Training');
  const run = open({ systems: [atlas, { ...borealis, requirementPolicy: badges }] });
  fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
  const options = [
    ...(screen.getByLabelText('Start From') as unknown as HTMLSelectElement).options
  ].map(option => option.text);
  assert.deepEqual(options, [
    'Choose rules',
    'DOE Unclassified System',
    'NNSA or DOE Classified System',
    'Copy from Borealis'
  ]);
  fireEvent.change(screen.getByLabelText('Start From'), {
    target: { value: 'Copy from Borealis' }
  });
  fireEvent.click(button('Fill In These Rules'));
  await act(async () => fireEvent.click(button('Save Changes')));
  assert.deepEqual(run.edits[0].requirementPolicy, badges);
});

test('a system can set how often its SAARs are revalidated', async () => {
  const run = open();
  fireEvent.click(button('Edit'));
  const saar = screen.getByLabelText('SAAR Renew Every (months)') as HTMLInputElement;
  assert.equal(saar.disabled, false);
  assert.equal(saar.value, '', 'built in, the SAAR never expires');
  enter(saar, '24');
  await act(async () => fireEvent.click(button('Save Changes')));
  assert.deepEqual(
    run.edits[0].requirementPolicy?.requirements.find(item => item.kind === 'SAAR'),
    { kind: 'SAAR', audience: 'All Users', renewalMonths: 24 }
  );
});
