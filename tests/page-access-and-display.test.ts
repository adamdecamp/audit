import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createElement as h } from 'react';

// The whole page, rendered as a browser runs it: the access choice, the read-only look, and the display choices
// (Dark Mode, Color Scheme) that are kept on this computer.
const harness = await import('./page-harness.ts');
const { Home, button, chooseAccess, closePage, openMappedPage, openPage, settle, until } = harness;
const { colorSchemeStorageKey } = await import('../app/lib/color-schemes.ts');

afterEach(closePage);

const app = () => document.querySelector('main.app') as unknown as HTMLElement;
const accessMode = () =>
  (window as unknown as { __trackerAccessMode?: string }).__trackerAccessMode;
const switchButtons = () =>
  screen.getAllByRole('button', {
    name: 'Switch to Full Access'
  }) as unknown as HTMLButtonElement[];
const switchButton = (where: 'banner' | 'header') =>
  switchButtons().find(control => !!control.closest('.read-only-banner') === (where === 'banner'))!;
const brandColor = () => document.documentElement.style.getPropertyValue('--rc-1e5848');

test('the page opens on the access choice, and Full Access opens the dashboard for changes', async () => {
  await openPage();
  assert.ok(!app().classList.contains('read-only-mode'));
  await chooseAccess('Full Access');
  assert.equal(accessMode(), 'full');
  assert.ok(!app().classList.contains('read-only-mode'));
  assert.ok(button('Manage Systems'));
});

test('Read-Only Access marks the whole page read-only and keeps lookup', async () => {
  await openPage();
  await chooseAccess('Read-Only Access');
  assert.equal(accessMode(), 'read-only');
  assert.ok(app().classList.contains('read-only-mode'));
  assert.ok(document.querySelector('.read-only-banner'));
  assert.equal(screen.queryAllByRole('button', { name: 'Manage Systems' }).length, 0);
});

test('a mapped Full Access session switches to Read-Only Access and back without restarting', async () => {
  await openMappedPage();
  // The session records the new access before the page shows it, so wait for what the operator sees.
  const switched = async (mode: 'read-only' | 'full', what: string) => {
    await until(() => app().classList.contains('read-only-mode') === (mode === 'read-only'), what);
    await until(() => accessMode() === mode, what);
  };
  fireEvent.click(button('Switch to Read-Only Access'));
  await switched('read-only', 'Read-Only Access');
  fireEvent.click(switchButton('banner'));
  await switched('full', 'Full Access from the banner');
  fireEvent.click(button('Switch to Read-Only Access'));
  await switched('read-only', 'Read-Only Access');
  fireEvent.click(switchButton('header'));
  await switched('full', 'Full Access from the header');
  assert.ok(button('Switch to Read-Only Access'));
});

test('neither switch works before a system folder is mapped', async () => {
  await openPage();
  await chooseAccess('Read-Only Access');
  const switches = switchButtons();
  assert.equal(switches.length, 2, 'the header and the read-only banner both offer the switch');
  assert.ok(switches.every(control => control.disabled));
});

test('keyboard users can skip straight to the User Directory', async () => {
  await openMappedPage();
  const skip = screen.getByRole('link', { name: 'Skip to User Directory' });
  assert.equal(skip.getAttribute('href'), '#user-directory');
  assert.equal(skip.className, 'skip-link');
  const directory = document.getElementById('user-directory') as unknown as HTMLElement;
  assert.equal(directory.tagName, 'SECTION');
  assert.equal(directory.getAttribute('tabindex'), '-1', 'the link can move focus to it');
  assert.equal(directory.getAttribute('aria-label'), 'User Directory');
});

test('saved Dark Mode and a saved Color Scheme apply before the first paint and are not overwritten', async () => {
  localStorage.setItem('isut-theme', 'dark');
  localStorage.setItem(colorSchemeStorageKey, JSON.stringify({ id: 'purple' }));
  render(h(Home));
  // Checked straight after the first render, before the saved choices are loaded into state.
  assert.ok(app().classList.contains('dark'));
  assert.notEqual(brandColor(), '');
  const purple = brandColor();
  await settle();
  assert.equal(localStorage.getItem('isut-theme'), 'dark');
  assert.deepEqual(JSON.parse(localStorage.getItem(colorSchemeStorageKey) ?? ''), { id: 'purple' });
  assert.ok(app().classList.contains('dark'));
  assert.equal(brandColor(), purple);
});

test('Dark Mode and the Color Scheme chosen in System Tools apply at once and are kept', async () => {
  await openPage();
  await chooseAccess('Read-Only Access');
  assert.equal(brandColor(), '', 'the original colors set no overrides');
  fireEvent.click(button(/Dark Mode/));
  await settle();
  assert.ok(app().classList.contains('dark'));
  assert.equal(localStorage.getItem('isut-theme'), 'dark');

  fireEvent.click(screen.getByText('System Tools'));
  fireEvent.click(button('Color Scheme'));
  await until(() => screen.queryAllByRole('radiogroup', { name: 'Color Scheme' }).length > 0);
  fireEvent.click(screen.getByRole('radio', { name: /Teal/ }));
  await settle();
  assert.notEqual(brandColor(), '');
  assert.deepEqual(JSON.parse(localStorage.getItem(colorSchemeStorageKey) ?? ''), { id: 'teal' });

  fireEvent.click(screen.getByRole('radio', { name: /A\.U\.D\.I\.T\. Blue/ }));
  await settle();
  assert.equal(brandColor(), '');
  fireEvent.click(button(/Light Mode/));
  await settle();
  assert.ok(!app().classList.contains('dark'));
  assert.equal(localStorage.getItem('isut-theme'), 'light');
});

test('directory filters and columns are kept for the next session, but the search text never is', async () => {
  const preferences = () =>
    JSON.parse(localStorage.getItem('audit-directory-preferences-v1') ?? '{}') as Record<
      string,
      unknown
    >;
  await openMappedPage();
  const select = (label: string) => screen.getByLabelText(label) as unknown as HTMLSelectElement;
  fireEvent.change(select('Compliance Status Filter'), { target: { value: 'Missing' } });
  fireEvent.change(screen.getByLabelText('Search User Directory'), {
    target: { value: 'brown' }
  });
  const columns = () =>
    within(screen.getByRole('group', { name: 'Requirement Columns' }))
      .getAllByRole('button')
      .filter(chip => chip.getAttribute('aria-pressed') === 'true')
      .map(chip => chip.textContent);
  const shown = columns();
  fireEvent.click(button(shown[0]!));
  await settle();
  assert.equal(preferences().statusFilter, 'Missing');
  assert.ok(Array.isArray(preferences().visibleColumnKinds));
  assert.ok(!JSON.stringify(preferences()).includes('brown'), 'a search can name a person');

  cleanup();
  render(h(Home));
  await chooseAccess('Full Access');
  await harness.addSystem('Atlas');
  await harness.mapFolder();
  assert.equal(select('Compliance Status Filter').value, 'Missing');
  assert.equal(
    (screen.getByLabelText('Search User Directory') as unknown as HTMLInputElement).value,
    ''
  );
  assert.deepEqual(columns(), shown.slice(1));
});
