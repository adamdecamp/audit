import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { officialEmailUpdate } from '../app/lib/user-update-utils.ts';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeIndex } from './code-match.ts';

const addUser = readFileSync(new URL('../app/components/AddUser.tsx', import.meta.url), 'utf8');

test('Add User refuses an Official Email another user in the system already has, before storing evidence', () => {
  const check = codeIndex(
    addUser,
    "if(existingEmails.some(value=>value.trim().toLowerCase()===u.email.trim().toLowerCase()))throw new InputError('That Official Email is already assigned to another user record."
  );
  assert.ok(check > 0, 'the duplicate check is present');
  assert.ok(
    check < codeIndex(addUser, 'storeEvidenceArtifact(root,'),
    'it runs before any evidence is stored'
  );
  codeMatch(
    readPageSource(),
    /<AddUser system=\{system\} organizations=\{orgs\} existingEmails=\{users\.filter\(item=>item\.systemId===system\.id\)\.map\(item=>item\.email\)\} onAdd=/
  );
});

test('Edit User Information already refuses the same duplicate, ignoring case', () => {
  const result = officialEmailUpdate('pat.kim@example.test', 'Vivian.Shaw@Example.test', [
    'vivian.shaw@example.test'
  ]);
  assert.equal(result.allowed, false);
});
