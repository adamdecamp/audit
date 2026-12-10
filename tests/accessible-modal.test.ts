import { dispatchTrusted } from './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, useRef, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

// The shared window used by every ordinary dialog, rendered in a jsdom page: where focus starts and returns, how Tab
// is kept inside the window and its notifications, how Escape, the backdrop, and × close it, and when closing asks
// about unsaved entries.

const { AccessibleModal, unsavedChangesPrompt, useMarkSaved } =
  await import('../app/components/AccessibleModal.tsx');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

/** Renders a window with two fields, a Save button that marks the first section saved, and a closing counter. */
function open(props: { closeDisabled?: boolean; showClose?: boolean; children?: ReactNode } = {}) {
  let closed = 0;
  const { children, ...options } = props,
    view = render(
      h(AccessibleModal, {
        label: 'Edit User',
        onClose: () => void closed++,
        ...options,
        children:
          children ??
          h(
            'div',
            null,
            h('input', { 'aria-label': 'First name' }),
            h('input', { 'aria-label': 'Last name' })
          )
      })
    );
  return { ...view, closed: () => closed };
}

const tab = (shiftKey = false) => fireEvent.keyDown(document, { key: 'Tab', shiftKey });
const escape = () => fireEvent.keyDown(document, { key: 'Escape' });

/** Asks the window to close and answers the unsaved-entries question, recording what was asked. */
function withConfirm(answer: boolean) {
  const asked: string[] = [];
  window.confirm = message => {
    asked.push(String(message));
    return answer;
  };
  return asked;
}

/** Types into a field the way a person does, so the window counts it as an unsaved entry. */
async function type(field: HTMLElement, value: string) {
  (field as HTMLInputElement).value = value;
  dispatchTrusted(field, new window.Event('input', { bubbles: true }));
}

test('the window is a labelled modal dialog that starts on its first real control', () => {
  open();
  const dialog = screen.getByRole('dialog', { name: 'Edit User' });
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  assert.equal(screen.getByRole('button', { name: 'Close Edit User' }).textContent, '×');
  assert.equal(document.activeElement, screen.getByLabelText('First name'));
});

test('a window with only a close button starts on it, and one with no controls focuses itself', () => {
  open({ children: h('p', null, 'Nothing to change.') });
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'Close Edit User' }));
  cleanup();
  open({ showClose: false, children: h('p', null, 'Nothing to change.') });
  assert.equal(document.activeElement, screen.getByRole('dialog'));
});

test('Escape, a click on the backdrop, and × close the window', () => {
  const view = open();
  escape();
  assert.equal(view.closed(), 1);
  fireEvent.mouseDown(view.container.querySelector('.backdrop')!);
  assert.equal(view.closed(), 2);
  fireEvent.click(screen.getByRole('button', { name: 'Close Edit User' }));
  assert.equal(view.closed(), 3);
});

test('a click inside the window does not close it', () => {
  const view = open();
  fireEvent.mouseDown(screen.getByRole('dialog'));
  fireEvent.mouseDown(screen.getByLabelText('First name'));
  assert.equal(view.closed(), 0);
});

test('a window that cannot close yet ignores Escape and the backdrop and disables ×', () => {
  const view = open({ closeDisabled: true });
  escape();
  fireEvent.mouseDown(view.container.querySelector('.backdrop')!);
  assert.equal(view.closed(), 0);
  assert.equal(
    (screen.getByRole('button', { name: 'Close Edit User' }) as HTMLButtonElement).disabled,
    true
  );
});

test('Escape closes only the newest window', () => {
  let outer = 0,
    inner = 0;
  render(
    h(
      'div',
      null,
      h(AccessibleModal, { label: 'Systems', onClose: () => void outer++, children: h('input') }),
      h(AccessibleModal, {
        label: 'Organizations',
        onClose: () => void inner++,
        children: h('input')
      })
    )
  );
  escape();
  assert.deepEqual([outer, inner], [0, 1]);
});

test('closing asks before throwing away typed entries, and stays open when the operator says no', async () => {
  const view = open();
  await type(screen.getByLabelText('First name'), 'Jacob');
  const asked = withConfirm(false);
  escape();
  fireEvent.mouseDown(view.container.querySelector('.backdrop')!);
  fireEvent.click(screen.getByRole('button', { name: 'Close Edit User' }));
  assert.deepEqual(asked, [unsavedChangesPrompt, unsavedChangesPrompt, unsavedChangesPrompt]);
  assert.equal(view.closed(), 0);
  withConfirm(true);
  escape();
  assert.equal(view.closed(), 1);
});

test('choosing from a list counts as an entry too', () => {
  const view = open({
    children: h(
      'select',
      { 'aria-label': 'Role' },
      h('option', null, 'General'),
      h('option', null, 'Privileged')
    )
  });
  dispatchTrusted(screen.getByLabelText('Role'), new window.Event('change', { bubbles: true }));
  const asked = withConfirm(false);
  escape();
  assert.deepEqual(asked, [unsavedChangesPrompt]);
  assert.equal(view.closed(), 0);
});

test('Shift+Tab from the window itself goes to its last control', () => {
  open();
  screen.getByRole('dialog').focus();
  assert.equal(tab(true), false);
  assert.equal(document.activeElement, screen.getByLabelText('Last name'));
});

test('closing does not ask about values the app set itself or fields marked to be ignored', async () => {
  const view = open({
    children: h(
      'div',
      null,
      h('input', { 'aria-label': 'Search' }),
      h('div', { 'data-ignore-unsaved': true }, h('input', { 'aria-label': 'Filter' }))
    )
  });
  screen.getByLabelText('Search').dispatchEvent(new window.Event('input', { bubbles: true }));
  await type(screen.getByLabelText('Filter'), 'Brown');
  const field = screen.getByLabelText('Filter');
  dispatchTrusted(field, new window.Event('change', { bubbles: true }));
  const asked = withConfirm(false);
  escape();
  assert.deepEqual(asked, []);
  assert.equal(view.closed(), 1);
});

test('saving a section forgets only the entries in that section', async () => {
  function Sections() {
    const markSaved = useMarkSaved(),
      contact = useRef<HTMLFieldSetElement>(null);
    return h(
      'div',
      null,
      h('fieldset', { ref: contact }, h('input', { 'aria-label': 'Email' })),
      h('input', { 'aria-label': 'Notes' }),
      h('button', { type: 'button', onClick: () => markSaved(contact.current) }, 'Save contact'),
      h('button', { type: 'button', onClick: () => markSaved(null) }, 'Save hidden section'),
      h('button', { type: 'button', onClick: () => markSaved() }, 'Save all')
    );
  }
  const view = open({ children: h(Sections) });
  await type(screen.getByLabelText('Email'), 'jacob.brown@example.com');
  fireEvent.click(screen.getByText('Save contact'));
  const asked = withConfirm(false);
  escape();
  assert.deepEqual(asked, [], 'the saved section no longer asks');
  assert.equal(view.closed(), 1);
  await type(screen.getByLabelText('Email'), 'jacob@example.com');
  await type(screen.getByLabelText('Notes'), 'Contractor');
  fireEvent.click(screen.getByText('Save contact'));
  fireEvent.click(screen.getByText('Save hidden section'));
  escape();
  assert.equal(asked.length, 1, 'an entry outside the saved section still asks');
  fireEvent.click(screen.getByText('Save all'));
  escape();
  assert.equal(asked.length, 1);
  assert.equal(view.closed(), 2);
});

test('Tab wraps from the last control to the first, and Shift+Tab from the first to the last', () => {
  open();
  const close = screen.getByRole('button', { name: 'Close Edit User' }),
    last = screen.getByLabelText('Last name');
  last.focus();
  assert.equal(tab(), false, 'the browser does not move on');
  assert.equal(document.activeElement, close);
  assert.equal(tab(true), false);
  assert.equal(document.activeElement, last);
  screen.getByLabelText('First name').focus();
  assert.equal(tab(), true, 'Tab between controls is left to the browser');
});

test('Tab skips hidden controls and stops on summary lines', () => {
  open({
    children: h(
      'div',
      null,
      h('input', { 'aria-label': 'Name' }),
      h('details', null, h('summary', null, 'View Details')),
      h('div', { hidden: true }, h('input', { 'aria-label': 'Hidden' })),
      h('input', { 'aria-label': 'Disabled', disabled: true }),
      h('button', { type: 'button', disabled: true }, 'Unavailable')
    )
  });
  screen.getByText('View Details').focus();
  tab();
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'Close Edit User' }));
});

test('notifications are part of the Tab loop between the window and back', () => {
  open();
  const notes = document.createElement('aside');
  notes.className = 'notification-center';
  notes.innerHTML =
    '<button type="button">Dismiss</button><button type="button">View Details</button>';
  document.body.appendChild(notes);
  const [dismiss, details] = [...notes.querySelectorAll('button')];
  screen.getByLabelText('Last name').focus();
  tab();
  assert.equal(document.activeElement, dismiss);
  details.focus();
  tab();
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'Close Edit User' }));
  tab(true);
  assert.equal(document.activeElement, details);
  dismiss.focus();
  tab(true);
  assert.equal(document.activeElement, screen.getByLabelText('Last name'));
});

test('Tab is left alone while the focus is somewhere else on the page', () => {
  open({ showClose: false, children: h('p', null, 'Working…') });
  const other = document.createElement('button');
  document.body.appendChild(other);
  other.focus();
  assert.equal(tab(), true);
  assert.equal(document.activeElement, other);
});

test('Tab on a window with nothing to focus keeps focus on the window', () => {
  open({ showClose: false, children: h('p', null, 'Working…') });
  const dialog = screen.getByRole('dialog');
  dialog.focus();
  assert.equal(tab(), false);
  assert.equal(document.activeElement, dialog);
});

test('the page behind cannot scroll while a window is open, and focus returns to the opener on closing', async () => {
  const opener = document.createElement('button');
  document.body.appendChild(opener);
  opener.focus();
  document.body.style.overflow = 'auto';
  const view = open();
  assert.equal(document.body.style.overflow, 'hidden');
  view.unmount();
  await act(async () => undefined);
  assert.equal(document.body.style.overflow, 'auto');
  assert.equal(document.activeElement, opener);
});
