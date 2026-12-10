import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readPageSource } from './page-source.ts';
import { codeMatch } from './code-match.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const page = readPageSource(),
  share = read('app/components/ShareWithOrganizationsModal.tsx'),
  contacts = read('app/components/UserOrganizationContacts.tsx'),
  status = read('app/components/OrganizationStatusModal.tsx');

test('the User Record shows the contacts for the user’s organization', () => {
  codeMatch(
    page,
    /<UserOrganizationContacts contacts=\{system\.organizationContacts\?\?\[\]\} organization=\{draft\.organization\}\/><ExtractionProvenancePanel/
  );
  codeMatch(
    contacts,
    /contact\.organization\.toUpperCase\(\)===organization\.toUpperCase\(\)/,
    'organization names match without regard to case, as elsewhere'
  );
  assert.match(contacts, /sortContacts\(/, 'standard positions are listed first');
  assert.match(contacts, /mailto:\$\{value\}/);
  assert.match(contacts, /No contacts are recorded for \{organization\}/);
});

// Quick Views and More Filters are rendered in tests/directory-header.test.ts.

test('Share with Organizations replaces the status-file button and opens each format with the organizations chosen', () => {
  codeMatch(page, /onSnapshot=\{\(\)=>setModal\('share'\)\}/);
  codeMatch(
    page,
    /onPdf=\{\(organizations,emailing\)=>\{setReportPreset\(\{systemIds:\[system\.id\],organizations,emailing\}\);setModal\('report'\)\}\}/
  );
  codeMatch(
    page,
    /onStatusFile=\{organization=>\{setStatusOrganization\(organization\);setModal\('organization-status'\)\}\}/
  );
  codeMatch(
    page,
    /onComplianceSnapshot=\{\(\)=>\{setReportPreset\(undefined\);setModal\('report'\)\}\}/,
    'the Reports menu still opens Compliance Snapshot with its usual defaults'
  );
  codeMatch(page, /useState<string\[\]>\(preset\?\.systemIds\?\?/);
  codeMatch(page, /useState<string\[\]>\(preset\?\.organizations\?\?/);
  codeMatch(page, /useState\(preset\?\.emailing\?\?false\)/);
  codeMatch(
    status,
    /first=organizations\.includes\(initialOrganization\)\?initialOrganization:organizations\[0\]/
  );
  codeMatch(
    share,
    /const active=users\.filter\(user=>!user\.disabled\)/,
    'the shared CSV covers active users, like the dashboard'
  );
  codeMatch(share, /organizationCsv\(system,active,chosen,asOf\)/);
  codeMatch(
    readFileSync(
      new URL('../app/application/organization-share-email.ts', import.meta.url),
      'utf8'
    ),
    /filteredDirectoryCsvRows\(activeUsers\.filter\(user=>!user\.disabled&&organizations\.includes\(user\.organization\)\),system,asOf\)/,
    'the CSV holds the chosen organizations’ active users'
  );
  codeMatch(
    share,
    /services\.audit\(`EXPORT ORGANIZATION COMPLIANCE CSV:/,
    'the CSV export is audited'
  );
  codeMatch(
    share,
    /disabled=\{busy\|\|chosen\.length!==1\} title=\{[^}]*\} onClick=\{\(\)=>onStatusFile\(chosen\[0\]\)\}/,
    'a single status file is for exactly one organization'
  );
});
