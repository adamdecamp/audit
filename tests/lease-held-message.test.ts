import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeDoesNotMatch } from './code-match.ts';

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

// Switching to Full Access while another operator has it is covered by tests/access-mode-session.test.ts.
