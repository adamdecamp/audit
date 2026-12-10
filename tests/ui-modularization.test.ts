import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { codeMatch } from './code-match.ts';

const page = fs.readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8');

test('session and access-mode panels are isolated from the main workflow module', () => {
  codeMatch(
    page,
    /import \{AccessModeGate,OperatorIdentityGate,SessionLock\} from '\.\/components\/SessionPanels\.tsx'/
  );
  assert.match(page, /<AccessModeGate/);
  assert.match(page, /<SessionLock/);
});
