import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, act } from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

// The screens that stand in front of the dashboard: the operator name prompt, the access choice, and the session lock.

const { OperatorIdentityGate, AccessModeGate, SessionLock } =
  await import('../app/components/SessionPanels.tsx');
const { editionLabel } = await import('../app/lib/app-edition.ts');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

const button = (name: string | RegExp) =>
  screen.getByRole('button', { name }) as unknown as HTMLButtonElement;
const hasButton = (name: string | RegExp) => screen.queryAllByRole('button', { name }).length > 0;
const settle = () => act(async () => await new Promise(resolve => setTimeout(resolve, 0)));

function accessGate() {
  const ran: string[] = [],
    opened: File[] = [];
  render(
    h(AccessModeGate, {
      onReadOnly: () => void ran.push('read-only'),
      onFull: () => void ran.push('full'),
      onOpenSnapshot: file => void opened.push(file)
    })
  );
  return { ran, opened };
}

test('the operator name prompt shows the verified Windows account and the edition, and focuses the name', () => {
  render(h(OperatorIdentityGate, { windowsUser: 'CORP\\jbrown', onSave: async () => undefined }));
  const dialog = screen.getByRole('dialog', { name: 'Enter Your Full Name' });
  assert.match(dialog.textContent ?? '', /verified your Windows account as CORP\\jbrown/);
  assert.match(dialog.textContent ?? '', new RegExp(`Verified Operator Identity ${editionLabel}`));
  assert.equal(document.activeElement, screen.getByLabelText('Full Name'));
});

test('the operator name is saved once, and a save that fails shows why and can be tried again', async () => {
  const saved: string[] = [];
  let finish: (error?: Error) => void = () => undefined;
  render(
    h(OperatorIdentityGate, {
      windowsUser: 'CORP\\jbrown',
      initialName: 'Jacob',
      onSave: fullName => {
        saved.push(fullName);
        return new Promise<void>((resolve, reject) => {
          finish = error => (error ? reject(error) : resolve());
        });
      }
    })
  );
  const name = screen.getByLabelText('Full Name') as unknown as HTMLInputElement;
  assert.equal(name.value, 'Jacob');
  fireEvent.change(name, { target: { value: 'Jacob Brown' } });
  const submitted = fireEvent.submit(name.form!);
  assert.equal(submitted, false, 'the page does not navigate');
  assert.deepEqual(saved, ['Jacob Brown']);
  assert.equal(button('Saving Identity…').disabled, true);
  assert.equal(name.disabled, true);
  fireEvent.submit(name.form!);
  assert.equal(saved.length, 1, 'a second submit while saving does nothing');

  finish(new Error('The launcher refused the name.'));
  await settle();
  assert.equal(screen.getByRole('alert').textContent, 'The launcher refused the name.');
  assert.equal(button('Continue').disabled, false);

  fireEvent.submit(name.form!);
  assert.equal(saved.length, 2);
  assert.equal(screen.queryAllByRole('alert').length, 0, 'the old error clears on a new try');
  finish();
  await settle();
  assert.equal(screen.queryAllByRole('alert').length, 0);
  assert.equal(button('Continue').disabled, false);
});

test('a save that fails without an Error says the profile could not be saved', async () => {
  render(
    h(OperatorIdentityGate, {
      windowsUser: 'CORP\\jbrown',
      onSave: () => Promise.reject('no')
    })
  );
  fireEvent.change(screen.getByLabelText('Full Name'), { target: { value: 'Jacob Brown' } });
  fireEvent.submit((screen.getByLabelText('Full Name') as unknown as HTMLInputElement).form!);
  await settle();
  assert.equal(screen.getByRole('alert').textContent, 'The operator profile could not be saved.');
});

test('the access choice offers Read-Only, Full Access, and a status file, and shows the edition', () => {
  const { ran } = accessGate();
  const dialog = screen.getByRole('dialog', { name: 'Choose Your Access' });
  assert.match(
    dialog.textContent ?? '',
    new RegExp(`A\\.U\\.D\\.I\\.T\\. Session ${editionLabel}`)
  );
  assert.match(
    button(/Read-Only Access/).textContent ?? '',
    /Multiple viewers · No editor lock · 15-minute inactivity timeout/
  );
  assert.match(
    button(/Full Access/).textContent ?? '',
    /Required startup health check · One exclusive editor/
  );
  assert.equal(
    document.activeElement,
    button(/Read-Only Access/),
    'focus starts on the first choice'
  );
  fireEvent.click(button(/Read-Only Access/));
  fireEvent.click(button(/Full Access/));
  assert.deepEqual(ran, ['read-only', 'full']);
});

test('opening an organization status file passes the file on and clears the picker', () => {
  const { opened } = accessGate();
  const input = screen.getByLabelText(
    /Open Organization Status File/
  ) as unknown as HTMLInputElement;
  assert.equal(input.type, 'file');
  const file = new File(['{}'], 'status.audit-status.json', { type: 'application/json' });
  // jsdom cannot hold a chosen file name in `value`, so record what the picker is reset to.
  const resets: string[] = [];
  Object.defineProperty(input, 'value', {
    configurable: true,
    get: () => resets.at(-1) ?? 'C:\\fakepath\\status.audit-status.json',
    set: (value: string) => void resets.push(value)
  });
  fireEvent.change(input, { target: { files: [file] } });
  assert.deepEqual(
    opened.map(item => item.name),
    ['status.audit-status.json']
  );
  assert.deepEqual(resets, [''], 'the same file can be chosen again');
  fireEvent.change(input, { target: { files: [] } });
  assert.equal(opened.length, 1, 'cancelling the picker opens nothing');
});

test('the access choices stay disabled until the page is interactive, so an early click is never lost', async () => {
  // On a cold start the server-rendered gate appears before React attaches its click handlers. A click in that
  // window used to do nothing and leave the gate open; disabled buttons make the browser (and Playwright) wait.
  const ran: string[] = [];
  const gate = () =>
    h(AccessModeGate, {
      onReadOnly: () => void ran.push('read-only'),
      onFull: () => void ran.push('full'),
      onOpenSnapshot: () => undefined
    });
  const container = document.createElement('div');
  container.innerHTML = renderToString(gate());
  document.body.appendChild(container);
  const controls = () =>
    [...container.querySelectorAll('button, input')] as unknown as HTMLInputElement[];
  assert.equal(controls().length, 3);
  for (const control of controls()) assert.equal(control.disabled, true, 'server-rendered');

  const root = await act(async () => hydrateRoot(container, gate()));
  for (const control of controls()) assert.equal(control.disabled, false, 'interactive');
  assert.equal(
    document.activeElement,
    controls()[0],
    'focus moves to the first choice once it can be used'
  );
  fireEvent.click(controls()[1]);
  assert.deepEqual(ran, ['full']);
  await act(async () => root.unmount());
});

function lock(props: Partial<Parameters<typeof SessionLock>[0]> = {}) {
  const ran: string[] = [];
  render(
    h(SessionLock, {
      accessMode: 'full',
      state: 'idle',
      message: 'You have been inactive.',
      portableHost: true,
      onReconnect: () => void ran.push('reconnect'),
      onEndSession: () => void ran.push('end'),
      ...props
    })
  );
  return ran;
}

test('an idle session asks whether the operator is still active', () => {
  const ran = lock();
  const dialog = screen.getByRole('dialog', { name: 'Are You Still Active?' });
  assert.match(dialog.textContent ?? '', /Exclusive Shared-System Session/);
  assert.match(dialog.textContent ?? '', /You have been inactive\./);
  assert.match(dialog.textContent ?? '', /only one writer for each mapped system folder/);
  assert.ok(!hasButton('End Session Safely'));
  fireEvent.click(button('Yes, Reconnect Me'));
  assert.deepEqual(ran, ['reconnect']);
});

test('a Read-Only lock says it cannot change the database', () => {
  lock({ accessMode: 'read-only', state: 'logged-off', portableHost: false });
  const dialog = screen.getByRole('dialog', { name: 'Logged Off' });
  assert.match(dialog.textContent ?? '', /Read-Only Session/);
  assert.match(dialog.textContent ?? '', /cannot modify the authoritative database/);
  assert.ok(hasButton('Reconnect'));
});

test('logging off in the portable application closes it, with no way back in that window', () => {
  lock({ state: 'logged-off' });
  const dialog = screen.getByRole('dialog', { name: 'Closing Application' });
  assert.match(dialog.textContent ?? '', /Reopen the executable to start a new session/);
  assert.equal(screen.queryAllByRole('button').length, 0);
});

test('blocked sessions always offer a safe exit that preserves recovery state', () => {
  const ran = lock({ state: 'blocked', message: 'The editor lock was lost.' });
  const dialog = screen.getByRole('dialog', { name: 'Session Disconnected' });
  assert.match(dialog.textContent ?? '', /preserves the protected local recovery workspace/);
  fireEvent.click(button('Try to Reconnect'));
  fireEvent.click(button('End Session Safely'));
  assert.deepEqual(ran, ['reconnect', 'end']);
});
