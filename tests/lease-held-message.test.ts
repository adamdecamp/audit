import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch, codeIndex } from './code-match.ts';

// A second operator choosing Full Access and mapping a folder that another operator has open is refused by the launcher.
// The message used to say only that "another operator holds the exclusive mapped-folder lease", with no next step.
const program = readFileSync(new URL('../portable-launcher/Program.cs', import.meta.url), 'utf8');

test('a folder open in Full Access elsewhere is refused with a next step', () => {
  assert.match(
    program,
    /else if \(!storage\.MapForFullSession\(systemId, pending\.Path, leaseSession\)\) \{ await Respond\(stream, 409, "text\/plain; charset=utf-8", Encoding\.UTF8\.GetBytes\("Another operator has this system open in Full Access\. To view it now, log off and sign in again with Read-Only Access; to make changes, wait until they log off\."\)/
  );
  codeDoesNotMatch(program, /holds the exclusive mapped-folder lease/);
});

test('Switch to Full Access while another operator has it stays in Read-Only with healthy storage and no error report', () => {
  const page = readPageSource(),
    start = codeIndex(
      page,
      'if(error instanceof SessionLeaseLostError){await downgradeLauncherSession()'
    ),
    branch = page.slice(
      start,
      codeIndex(
        page,
        "const reported=await reportOperationalError('Switch to Full Access failed.'",
        start
      )
    );
  assert.ok(start >= 0);
  codeMatch(
    branch,
    /setAccessMode\('read-only'\);lastActivity\.current=Date\.now\(\);setSessionState\('active'\);setSessionMessage\(''\);/,
    'the switch set the session to starting, so it must be made active again or the header buttons stay disabled'
  );
  codeMatch(branch, /updateHealth\(systemId,\{status:'healthy'/);
  codeMatch(
    branch,
    /notify\(`\$\{error\.message\} Read-Only Access remains active; choose Switch to Full Access again after they log off\.`,'info','Full Access Is in Use'\);return\}/
  );
  codeDoesNotMatch(branch, /reportOperationalError|activateReadOnlyRecovery/);
});
