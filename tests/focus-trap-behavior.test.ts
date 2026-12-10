import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

// The focus trap used by blocking screens that are not ordinary windows (the identity and access gates, the session
// lock, the previous-logon notice, the recovery panels, and the Sync PDF preview), rendered in a jsdom page.

const { DetachedScreen, PlacedScreen, Screen } = await import('./focus-trap-screens.tsx');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

/** A control on the page behind the screens. */
function pageButton(label = 'Page control') {
  const button = document.createElement('button');
  button.textContent = label;
  document.body.insertBefore(button, document.body.firstChild);
  return button;
}

const settle = () => act(async () => undefined);
const tab = (shiftKey = false) => fireEvent.keyDown(document, { key: 'Tab', shiftKey });
const button = (name: string) => screen.getByRole('button', { name });

function notifications() {
  const notes = document.createElement('aside');
  notes.className = 'notification-center';
  notes.innerHTML =
    '<button type="button">Dismiss</button><button type="button">View Details</button>';
  document.body.appendChild(notes);
  return [...notes.querySelectorAll('button')];
}

test('focus moves into a screen when it appears, unless the screen already placed it there', async () => {
  pageButton().focus();
  render(h(Screen, { label: 'Lock' }));
  await settle();
  assert.equal(document.activeElement, button('Lock first'));
  cleanup();
  render(h(PlacedScreen));
  await settle();
  assert.equal(document.activeElement, screen.getByLabelText('Password'));
});

test('a screen with nothing to focus takes the focus itself', async () => {
  render(h(Screen, { label: 'Working', children: h('p', null, 'Please wait.') }));
  await settle();
  assert.equal(document.activeElement, screen.getByRole('dialog'));
  assert.equal(tab(), false, 'Tab stays put');
  assert.equal(document.activeElement, screen.getByRole('dialog'));
  screen.getByRole('dialog').blur();
  tab();
  assert.equal(document.activeElement, screen.getByRole('dialog'), 'and comes back from outside');
});

test('Escape runs the screen’s own action and never reaches the page behind it', async () => {
  let closed = 0,
    reachedPage = 0;
  window.addEventListener('keydown', () => void reachedPage++);
  render(h(Screen, { label: 'Preview', onEscape: () => void closed++ }));
  await settle();
  assert.equal(fireEvent.keyDown(document, { key: 'Escape' }), false);
  assert.deepEqual([closed, reachedPage], [1, 0]);
});

test('Escape is handled before any handler on the page sees it', async () => {
  let reachedPage = 0,
    closed = 0;
  document.body.addEventListener('keydown', () => void reachedPage++);
  render(h(Screen, { label: 'Preview', onEscape: () => void closed++ }));
  await settle();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  assert.deepEqual([closed, reachedPage], [1, 0]);
});

test('a screen that stops offering Escape ignores it from then on', async () => {
  let closed = 0;
  const view = render(h(Screen, { label: 'Preview', onEscape: () => void closed++ }));
  await settle();
  view.rerender(h(Screen, { label: 'Preview' }));
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(closed, 0);
});

test('other keys are left alone', async () => {
  render(h(Screen, { label: 'Lock' }));
  await settle();
  button('Lock last').focus();
  assert.equal(fireEvent.keyDown(document, { key: 'Enter' }), true);
  assert.equal(document.activeElement, button('Lock last'));
});

test('a screen that must be answered ignores Escape, and the page behind does not see it', async () => {
  let reachedPage = 0;
  window.addEventListener('keydown', () => void reachedPage++);
  render(h(Screen, { label: 'Lock' }));
  await settle();
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(reachedPage, 0);
  assert.ok(screen.getByRole('dialog'));
});

test('only the newest screen on the page acts', async () => {
  let preview = 0,
    review = 0;
  const view = render(
    h(
      'div',
      null,
      h(Screen, { label: 'Review', onEscape: () => void review++ }),
      h(Screen, { label: 'Preview', onEscape: () => void preview++ })
    )
  );
  await settle();
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.deepEqual([review, preview], [0, 1]);
  view.rerender(
    h(
      'div',
      null,
      h(Screen, { label: 'Review', onEscape: () => void review++ }),
      h(Screen, { label: 'Preview', active: false, onEscape: () => void preview++ })
    )
  );
  await settle();
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.deepEqual([review, preview], [1, 1], 'a screen that is no longer active steps aside');
});

test('a screen whose element is gone from the page leaves the keyboard to the one before it', async () => {
  let review = 0;
  render(
    h(
      'div',
      null,
      h(Screen, { label: 'Review', onEscape: () => void review++ }),
      h(DetachedScreen, { onEscape: () => assert.fail('a screen not on the page must not act') })
    )
  );
  await settle();
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(review, 1);
});

test('Tab from outside the screen is pulled in, at the start or, with Shift, at the end', async () => {
  render(h(Screen, { label: 'Lock' }));
  await settle();
  // Focus left on the page (for example after a click on empty space) rather than moved to a control there.
  (document.activeElement as HTMLElement).blur();
  assert.equal(tab(), false);
  assert.equal(document.activeElement, button('Lock first'));
  (document.activeElement as HTMLElement).blur();
  tab(true);
  assert.equal(document.activeElement, button('Lock last'));
  const [, details] = notifications();
  (document.activeElement as HTMLElement).blur();
  tab();
  assert.equal(document.activeElement, button('Lock first'));
  (document.activeElement as HTMLElement).blur();
  tab(true);
  assert.equal(document.activeElement, details, 'the end of the loop is the last notification');
});

test('Tab wraps around the screen, and with notifications passes through them on the way', async () => {
  render(h(Screen, { label: 'Lock' }));
  await settle();
  button('Lock last').focus();
  assert.equal(tab(), false);
  assert.equal(document.activeElement, button('Lock first'));
  tab(true);
  assert.equal(document.activeElement, button('Lock last'));
  button('Lock first').focus();
  assert.equal(tab(), true, 'Tab between controls is left to the browser');
  const [dismiss, details] = notifications();
  button('Lock last').focus();
  tab();
  assert.equal(document.activeElement, dismiss);
  details.focus();
  tab();
  assert.equal(document.activeElement, button('Lock first'));
  tab(true);
  assert.equal(document.activeElement, details);
  dismiss.focus();
  tab(true);
  assert.equal(document.activeElement, button('Lock last'));
});

test('Shift+Tab from the screen itself goes to its last control', async () => {
  render(h(Screen, { label: 'Lock' }));
  await settle();
  screen.getByRole('dialog').focus();
  tab(true);
  assert.equal(document.activeElement, button('Lock last'));
});

test('focus that lands outside the screen is pulled back at once, but notifications may keep it', async () => {
  const outside = pageButton();
  render(h(Screen, { label: 'Lock' }));
  await settle();
  outside.focus();
  assert.equal(document.activeElement, button('Lock first'));
  const [dismiss] = notifications();
  dismiss.focus();
  assert.equal(document.activeElement, dismiss);
});

test('closing gives focus back to the control that opened the screen', async () => {
  const opener = pageButton('Lock now');
  opener.focus();
  const view = render(h(Screen, { label: 'Lock' }));
  await settle();
  view.unmount();
  await settle();
  assert.equal(document.activeElement, opener);
});

test('closing leaves the focus alone when something else took it', async () => {
  const opener = pageButton('Lock now'),
    other = pageButton('Other');
  opener.focus();
  const view = render(h(Screen, { label: 'Lock' }));
  await settle();
  view.unmount();
  other.focus();
  await settle();
  assert.equal(document.activeElement, other);
});

test('once every screen has closed, the keyboard belongs to the page again', async () => {
  const outside = pageButton();
  const view = render(h(Screen, { label: 'Lock' }));
  await settle();
  view.unmount();
  await settle();
  outside.focus();
  assert.equal(document.activeElement, outside);
  assert.equal(tab(), true);
  assert.equal(fireEvent.keyDown(document, { key: 'Escape' }), true);
});

test('an inactive screen does not take the keyboard', async () => {
  const outside = pageButton();
  outside.focus();
  render(h(Screen, { label: 'Lock', active: false }));
  await settle();
  assert.equal(document.activeElement, outside);
  assert.equal(tab(), true);
});
