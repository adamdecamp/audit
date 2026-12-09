import assert from 'node:assert/strict';
import test from 'node:test';
import { dialogLabelFor } from '../app/components/dialog-labels.ts';

test('each dialog is announced by its own name, and an unnamed one by the generic name', () => {
  assert.equal(dialogLabelFor('systems'), 'Manage Information Systems');
  assert.equal(dialogLabelFor('organization-status'), 'Organization Status File');
  assert.equal(dialogLabelFor('sync-review'), 'Review Sync Results');
  assert.equal(dialogLabelFor('colors'), 'Color Scheme');
  assert.equal(dialogLabelFor('evidence'), 'A.U.D.I.T. Dialog');
  assert.equal(dialogLabelFor('sync-scope'), 'A.U.D.I.T. Dialog');
  assert.equal(dialogLabelFor(null), 'A.U.D.I.T. Dialog');
});
