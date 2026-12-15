import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, Fragment } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// Restore Backup replaces every record of a system. The operator confirms which snapshot replaces how many users
// before anything is restored, and cancelling restores nothing.

const { RestoreModal } = await import('../app/components/RecoveryPanel.tsx');
const { ConfirmationCenter } = await import('../app/components/ConfirmationCenter.tsx');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

function open() {
  const restored: string[] = [];
  render(
    h(
      Fragment,
      null,
      h(RestoreModal, {
        candidates: [
          {
            filename: 'user-tracker-2026-12-15T02-15-13-664Z.json.gz',
            created: '2026-12-15T02:15:13.664Z',
            systemName: 'Atlas',
            userCount: 2,
            valid: true
          },
          {
            filename: 'user-tracker-2026-12-15T02-03-08-448Z.json.gz',
            created: '2026-12-15T02:03:08.448Z',
            systemName: 'Atlas',
            userCount: 1,
            valid: true
          }
        ],
        loading: false,
        saving: false,
        drill: null,
        drillLoading: false,
        onDrill: () => undefined,
        onRestore: filename => restored.push(filename)
      }),
      h(ConfirmationCenter)
    )
  );
  return restored;
}

test('a single-user backup reads "1 User"', () => {
  open();
  assert.ok(screen.getByText(/Atlas · 1 User(?!s)/));
  assert.ok(screen.getByText(/Atlas · 2 Users/));
});

test('Restore Selected Backup asks first, and only a confirmed restore runs', async () => {
  const restored = open();
  fireEvent.click(screen.getAllByRole('radio')[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Restore Selected Backup' }));
  const question = await screen.findByText(/^Restore the backup from /);
  assert.ok(question);
  assert.ok(screen.getByText(/replaced by this snapshot, which holds 2 users/));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => assert.equal(screen.queryByText(/^Restore the backup from /), null));
  assert.deepEqual(restored, []);

  fireEvent.click(screen.getByRole('button', { name: 'Restore Selected Backup' }));
  await screen.findByText(/^Restore the backup from /);
  fireEvent.click(screen.getByRole('button', { name: 'Restore Backup' }));
  await waitFor(() =>
    assert.deepEqual(restored, ['user-tracker-2026-12-15T02-15-13-664Z.json.gz'])
  );
});
