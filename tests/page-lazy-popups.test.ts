import './dom.ts';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { MessageChannel } from 'node:worker_threads';
import { after, test } from 'node:test';
import { screen } from '@testing-library/react';

// The pop-up windows on the whole page: none loads with the page, opening one loads only it without blanking the
// page while it loads, and the rest load in the background once the browser is idle.
const popups = [
  'SyncReview.tsx',
  'DocumentRenamerModal.tsx',
  'SystemsModal.tsx',
  'EvidenceUnarchiveModal.tsx',
  'AddUser.tsx',
  'UserModal.tsx',
  'MessageAutomation.tsx',
  'ComplianceReportModal.tsx'
];
const loaded = new Set<string>(),
  { port1, port2 } = new MessageChannel();
port1.on('message', (url: string) => loaded.add(url.slice(url.lastIndexOf('/') + 1)));
port1.unref();
register('./module-load-gate.mjs', import.meta.url, {
  data: { port: port2, hold: popups },
  transferList: [port2]
});
const release = (name: string) => port1.postMessage({ release: name });

// The page asks the browser to preload when idle; the test decides when the browser is idle.
const idle: { run: () => void; options?: { timeout: number } }[] = [];
(globalThis as unknown as { requestIdleCallback: unknown }).requestIdleCallback = (
  run: () => void,
  options?: { timeout: number }
) => idle.push({ run, options });

const { addSystem, button, chooseAccess, closePage, mapFolder, openPage, settle, until } =
  await import('./page-harness.ts');
after(closePage);

/** The rest of the page stays on screen and still answers the operator while a window loads. */
async function pageStaysUp() {
  assert.ok(document.getElementById('user-directory'), 'the User Directory stays on the page');
  const app = document.querySelector('main.app')!,
    dark = app.classList.contains('dark');
  button(dark ? /Light Mode/ : /Dark Mode/).click();
  await settle();
  assert.equal(app.classList.contains('dark'), !dark, 'Dark Mode still switches');
}

test('the page opens without loading any pop-up window', async () => {
  await openPage();
  await chooseAccess('Full Access');
  await settle();
  assert.deepEqual(
    popups.filter(name => loaded.has(name)),
    [],
    'no pop-up window loads with the page'
  );
  assert.equal(idle.length, 1, 'the page asks to preload once the browser is idle');
  assert.deepEqual(idle[0].options, { timeout: 5000 });
});

test('opening a pop-up window loads only that window, and the page stays up while it loads', async () => {
  button('Manage Systems').click();
  await until(() => loaded.has('SystemsModal.tsx'), 'Manage Systems to start loading');
  await settle();
  assert.equal(screen.queryAllByLabelText('System Name').length, 0, 'the window is still loading');
  await pageStaysUp();
  release('SystemsModal.tsx');
  await until(() => screen.queryAllByLabelText('System Name').length > 0, 'Manage Systems');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
  assert.deepEqual(
    popups.filter(name => loaded.has(name)),
    ['SystemsModal.tsx'],
    'only the opened window loaded'
  );

  await addSystem('Atlas');
  await mapFolder();
  button(/Add User/, document.getElementById('user-directory')!).click();
  await until(() => loaded.has('AddUser.tsx'), 'Add User to start loading');
  await settle();
  assert.equal(screen.queryAllByLabelText('Last Name').length, 0, 'Add User is still loading');
  await pageStaysUp();
  release('AddUser.tsx');
  await until(() => screen.queryAllByLabelText('Last Name').length > 0, 'Add User');
});

test('the other pop-up windows load in the background once the browser is idle', async () => {
  const unopened = popups.filter(name => !loaded.has(name));
  assert.equal(unopened.length, 6);
  for (const name of unopened) release(name);
  idle[0].run();
  await until(() => popups.every(name => loaded.has(name)), 'every pop-up window to load');
});
