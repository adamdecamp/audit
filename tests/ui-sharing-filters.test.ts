import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readPageSource } from './page-source.ts';
import { codeMatch } from './code-match.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const page = readPageSource(),
  share = read('app/components/ShareWithOrganizationsModal.tsx'),
  contacts = read('app/components/UserOrganizationContacts.tsx');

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
  // Each share format opening its window with the organizations chosen, and the Reports menu opening Compliance
  // Snapshot with its usual defaults, are run on the whole page in tests/page-sharing.test.ts.
  codeMatch(page, /useState<string\[\]>\(preset\?\.systemIds\?\?/);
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
});
