import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { organizationStatusTrustNote } from '../app/application/organization-status-package.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

import { readPageSource } from './page-source.ts';

const page = readPageSource();
const statusModal = readFileSync(
  new URL('../app/components/OrganizationStatusModal.tsx', import.meta.url),
  'utf8'
);
const sessionPanels = readFileSync(
  new URL('../app/components/SessionPanels.tsx', import.meta.url),
  'utf8'
);
const launcher = readFileSync(new URL('../portable-launcher/Program.cs', import.meta.url), 'utf8');

test('organization snapshots include disabled users and exclude sensitive storage metadata', () => {
  codeMatch(
    statusModal,
    /organizationUsers=users\.filter\(user=>user\.organization===organization\)/
  );
  assert.match(statusModal, /including \$\{disabledCount\} disabled/);
  codeDoesNotMatch(statusModal, /OrganizationStatusPayload[\s\S]{0,600}artifact\.path/);
  assert.match(
    statusModal,
    /Evidence files, file paths, audit logs, and every other organization are excluded/
  );
  // The ISSO address is filled in from Organization Contacts when one is recorded.
  codeMatch(
    statusModal,
    /organizationContactEmails\(system\.organizationContacts\?\?\[\],organization,\['ISSO'\]\)/
  );
});

test('the portable launcher prepares a validated ISSO To-line draft with a bounded snapshot attachment', () => {
  assert.match(launcher, /25 \* 1024 \* 1024/);
  assert.match(launcher, /\.audit-status\.json/);
  assert.match(launcher, /AUDIT Organization Status/);
  assert.match(launcher, /InvokeMember\("To"/);
});

test('the startup gate can import a damage-checked organization snapshot in read-only mode', () => {
  assert.match(sessionPanels, /Open Organization Status File/);
  assert.match(page, /parseOrganizationStatusPackage/);
  assert.match(page, /setAccessMode\('read-only'\)/);
  assert.match(page, /organizationStatusTrustNote\(requiresPassphrase\)/);
});

test('snapshot wording does not claim an unkeyed checksum proves authenticity', () => {
  codeDoesNotMatch(page, /Integrity-verified organization snapshot/);
  assert.match(organizationStatusTrustNote(false), /file damage/);
  assert.match(organizationStatusTrustNote(false), /does not prove who created it/);
  assert.match(organizationStatusTrustNote(true), /not altered/);
});
