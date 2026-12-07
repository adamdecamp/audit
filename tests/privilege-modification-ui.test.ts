import assert from 'node:assert/strict';
import test from 'node:test';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

const page = readPageSource();
const userModal = page.slice(
  page.indexOf('function UserModal('),
  page.indexOf('function MessageAutomation(')
);

test('privilege modification accepts an operator-entered Privileged User Type', () => {
  codeMatch(userModal, /\[privilegedTypeText,setPrivilegedTypeText\]/);
  codeMatch(
    userModal,
    /Privileged User Type\(s\)<input[^>]*value=\{privilegedTypeText\}[^>]*onChange=\{e=>setDraftPrivilegedTypes\(e\.target\.value\)\}/
  );
  assert.match(userModal, /A leading underscore is optional/);
  codeDoesNotMatch(userModal, /Privileged Username\(s\)/);
  codeDoesNotMatch(userModal, /Derived PRIV User Type\(s\)/);
});

test('the User Record window closes once an update is stored, and stays open when it fails', () => {
  codeMatch(page, /onSave=\{saveUser\} onSaved=\{\(\)=>setModal\(null\)\}/);
  // Both calls sit after the awaited save inside the try, so a failed save leaves the window and the entries in place.
  codeMatch(
    userModal,
    /await onSave\(updated,`MODIFY USER: [\s\S]*?\);setDraft\(updated\);\/\/[^\n]*\n\s*notify\(`\$\{updated\.last\}, \$\{updated\.first\} was updated and saved\.[\s\S]*?'success','User Record Saved'\);onSaved\(\);\}catch\(error\)/
  );
  codeMatch(
    userModal,
    /const updated=await onEditInfo\(user,[\s\S]*?setEditingInfo\(false\);if\(!otherEntriesPending\)onSaved\(\)\}catch\(error\)/
  );
  // Saving the name or email leaves the window open while files, an exception, or an access change are still pending in it.
  codeMatch(
    userModal,
    /const otherEntriesPending=Object\.keys\(uploads\)\.length>0\|\|!!saar\|\|statusChange\|\|modify\|\|deleteRequested\|\|!!oneLine\(exceptionReason\)\|\|!!oneLine\(exceptionApprover\);/
  );
  // Exceptions and Outlook drafts are steps within a review, so they keep the window open.
  assert.equal(userModal.match(/onSaved\(\)/g)?.length, 2);
});

test('privilege modification records type changes rather than requiring a username suffix', () => {
  codeMatch(
    userModal,
    /draft\.privilegedTypes\.length>0&&draft\.privilegedTypes\.every\(validPrivilegedType\)/
  );
  codeMatch(
    userModal,
    /actionParts\.push\(privilegedTypeChangeText\(user\.privilegedTypes,draft\.privilegedTypes\)\)/
  );
  codeDoesNotMatch(userModal, /changed privileged usernames from/);
});

test('active compliance exceptions satisfy newly required privilege evidence', () => {
  // Evidence every user of the system needs is never "newly required" by a role change, whatever the system requires.
  codeMatch(
    userModal,
    /changeKinds=modify\?newRequired\.filter\(kind=>!allUserKindsFor\(user\.systemId\)\.includes\(kind\)&&!originalRequired\.includes\(kind\)&&!exceptionFor\(draft,kind\)\):\[\]/
  );
  codeDoesNotMatch(userModal, /changeKinds\.every\(kind=>uploads\[kind\]\)/);
  codeMatch(userModal, /missingChangeKinds=changeKinds\.filter\(kind=>!uploads\[kind\]\)/);
  assert.match(userModal, /left newly required evidence Missing/);
  codeMatch(userModal, /will remain Missing and will not block this account upgrade/);
});

test('multiple compliance exceptions accumulate from the current draft instead of replacing one another', () => {
  codeMatch(userModal, /exceptions=\[\.\.\.\(draft\.exceptions\?\?\[\]\),item\]/);
  codeMatch(userModal, /const exceptions=\(draft\.exceptions\?\?\[\]\)\.map/);
  codeDoesNotMatch(userModal, /exceptions=\[\.\.\.\(user\.exceptions\?\?\[\]\),item\]/);
});

test('verified SAAR Sync candidates carry detected account roles and privileged types', () => {
  codeMatch(page, /roles:detectedAccount\.roles,privilegedTypes:detectedAccount\.privilegedTypes/);
  codeMatch(page, /action:'Update account role from verified SAAR'/);
  assert.match(page, /verifiedTouchedArtifactKeys\.has\(`\$\{user\.id\}:SAAR`\)/);
});
