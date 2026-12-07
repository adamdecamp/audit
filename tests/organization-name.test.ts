import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { existingOrganizationName } from '../app/lib/organization-name.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

import { readPageSource } from './page-source.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('a typed storage organization keeps the spelling of an existing organization', () => {
  const existing = ['GOV', 'LM', 'Army Cyber'];
  assert.equal(existingOrganizationName('gov', existing), 'GOV');
  assert.equal(existingOrganizationName('  army cyber ', existing), 'Army Cyber');
  assert.equal(existingOrganizationName(' New Org ', existing), 'New Org');
  assert.equal(existingOrganizationName('', existing), '');
});

test('Add User and Edit User Information save the existing organization spelling', () => {
  const addUser = read('../app/components/AddUser.tsx'),
    userModal = read('../app/components/UserModal.tsx'),
    page = readPageSource();
  codeMatch(
    addUser,
    /user:UserRecord=\{\.\.\.u,organization:existingOrganizationName\(u\.organization,organizations\)\};/
  );
  codeMatch(addUser, /record:UserRecord=\{\.\.\.user,email:u\.email\.trim\(\),/);
  assert.match(addUser, /list="add-user-organizations"/);
  codeMatch(
    userModal,
    /onEditInfo\(user,\{\.\.\.identityDraft,organization:existingOrganizationName\(identityDraft\.organization,organizations\),/
  );
  codeMatch(page, /<AddUser system=\{system\} organizations=\{orgs\} /);
});

test('Add User stores evidence under the existing organization spelling', () => {
  const addUser = read('../app/components/AddUser.tsx');
  codeMatch(addUser, /storeEvidenceArtifact\(root,user,kind,uploads\[kind\],'Manual Add'\)/);
  codeDoesNotMatch(addUser, /storeEvidenceArtifact\(root,u,/);
});

test("Sync saves a reviewed new user's organization with an existing organization's spelling", () => {
  codeMatch(
    readPageSource(),
    /newDiscoveries\.map\(item=>approvedNewUserRecord\(item\.record,pendingSync\.users\.map\(user=>user\.organization\)\)\)/
  );
  codeMatch(
    read('../app/application/sync-review-utils.ts'),
    /organization:existingOrganizationName\(line\(record\.organization,200\),existingOrganizations\)/
  );
});
