import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch, codeIndex } from './code-match.ts';

const modal = readFileSync(new URL('../app/components/SystemsModal.tsx', import.meta.url), 'utf8');

test('Add System refuses a name another information system already uses', () => {
  // Two systems with one name cannot be told apart in reports, pickers, or audit entries.
  codeMatch(
    modal,
    /existing=systems\.find\(system=>oneLine\(system\.name\)\.toUpperCase\(\)===cleanName\.toUpperCase\(\)\);if\(existing\)\{setMessage\(`An information system named \$\{existing\.name\} already exists\./
  );
  assert.ok(
    codeIndex(modal, 'if(existing){') < codeIndex(modal, 'setSystems([...systems,'),
    'the check runs before the system is added'
  );
});
