import assert from 'node:assert/strict';
import test from 'node:test';
import { readPageSource } from './page-source.ts';
import { codeMatch } from './code-match.ts';

// Privilege changes, exceptions, and when the window closes are checked by rendering the User Record window in
// tests/user-modal.test.ts. What stays here is the page's wiring and the one rule a default system cannot show.
const page = readPageSource();
const userModal = page.slice(
  page.indexOf('function UserModal('),
  page.indexOf('function MessageAutomation(')
);

test('the User Record window closes once an update is stored', () => {
  codeMatch(page, /onSave=\{saveUser\} onSaved=\{\(\)=>setModal\(null\)\}/);
});

test('evidence every user of the system needs is never newly required by a role change', () => {
  // Whatever the system requires; a default system requires the same evidence of every role.
  codeMatch(
    userModal,
    /changeKinds=modify\?newRequired\.filter\(kind=>!allUserKindsFor\(user\.systemId\)\.includes\(kind\)&&!originalRequired\.includes\(kind\)&&!exceptionFor\(draft,kind\)\):\[\]/
  );
  codeMatch(userModal, /missingChangeKinds=changeKinds\.filter\(kind=>!uploads\[kind\]\)/);
});

test('verified SAAR Sync candidates carry detected account roles and privileged types', () => {
  codeMatch(page, /action:'Update account role from verified SAAR'/);
  assert.match(page, /verifiedTouchedArtifactKeys\.has\(`\$\{user\.id\}:SAAR`\)/);
});
