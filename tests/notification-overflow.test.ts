import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { notify } from '../app/lib/notifications.ts';

const { NotificationCenter } = await import('../app/components/NotificationCenter.tsx');

afterEach(cleanup);

// Error notices stay until dismissed, and pop-up windows and the full-screen gates can be taller than a short or
// zoomed window. These rules keep every close button and gate button reachable there. jsdom has no layout, so the
// CSS is checked by its rules; Dismiss All is checked by rendering the Notification Center.
const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8'),
  rule = (selector: string) => {
    const start = css.indexOf(`${selector}{`);
    assert.ok(start >= 0, `${selector} has a rule`);
    return css.slice(start, css.indexOf('}', start));
  };

test('two or more notices offer Dismiss All, which clears every notice at once', () => {
  render(h(NotificationCenter));
  act(() => notify('The share could not be reached.', 'error'));
  assert.equal(
    screen.queryByRole('button', { name: /Dismiss All/ }),
    null,
    'one notice has its own ×'
  );
  act(() => notify('The second share could not be reached.', 'error'));
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss All (2)' }));
  assert.equal(screen.queryByText(/could not be reached/), null);
  assert.equal(screen.queryByRole('button', { name: /Dismiss All/ }), null);
});

test('the notification stack fits the window and scrolls, so every close button stays reachable', () => {
  const stack = rule('.notification-center');
  assert.match(stack, /max-height:calc\(100vh - 44px\)/);
  assert.match(stack, /overflow-y:auto/);
  assert.match(rule('.notification-dismiss-all'), /pointer-events:auto;position:sticky;top:0/);
});

test('a long title or unbroken path cannot push a notice close button past its edge', () => {
  assert.match(rule('.notification>div strong'), /min-width:0;overflow-wrap:anywhere/);
  assert.match(rule('.notification>div button'), /flex-shrink:0/);
  assert.match(rule('.notification p'), /overflow-wrap:anywhere/);
  assert.match(rule('.notification pre'), /overflow-wrap:anywhere/);
});

test('a pop-up window close button stays pinned while its content scrolls', () => {
  assert.match(rule('.modal>.close'), /position:sticky;top:-14px;right:auto;z-index:2;float:right/);
  assert.match(rule('.evidence-modal>.close'), /position:absolute;float:none;margin:0/);
});

test('the session lock, access choice and last logon notice scroll on a short window', () => {
  const gates = rule('.session-lock,.access-mode-gate,.last-logon-notice');
  assert.match(gates, /overflow-y:auto/);
  assert.match(gates, /align-items:safe center/);
  // The shared rule must come after each gate's own place-items, or that shorthand would reset the safe centering.
  const shared = css.indexOf('.session-lock,.access-mode-gate,.last-logon-notice{');
  for (const gate of ['.session-lock{', '.access-mode-gate{', '.last-logon-notice{'])
    assert.ok(css.indexOf(gate) < shared, `${gate} comes before the shared scroll rule`);
});

test('the directory scrolls in a window-high box with its headings pinned, at every width', () => {
  assert.match(rule('.directory .table-wrap'), /max-height:calc\(100vh - 24px\)/);
  assert.match(
    rule('.directory .table-wrap thead th'),
    /position:sticky;top:0;z-index:4;background:#fff/
  );
  // The narrow-screen rule that unpins the first two columns must not unpin their headings.
  const narrow = css.slice(css.indexOf('@media(max-width:900px){.toolbar-menus'));
  assert.match(
    narrow,
    /\.directory \.table-wrap thead th:nth-child\(n\)\{position:sticky;left:auto\}/
  );
  assert.match(rule('.user-link'), /text-align:left/);
});
