import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch } from './code-match.ts';

// With no system folder mapped (a new workstation, or after the folder became unavailable) Log Off used to be disabled,
// leaving the operator no way to end the session except closing the window.
const header = readFileSync(
  new URL('../app/components/OperatorDashboardHeader.tsx', import.meta.url),
  'utf8'
);

test('Log Off is available while no folder is mapped', () => {
  codeMatch(
    header,
    /disabled=\{props\.syncRunning\|\|!\(active\|\|props\.sessionState==='unmapped'\)\} onClick=\{props\.onLogOff\}>Log Off</
  );
});

// Log Off with no folder mapped is run in tests/session-lifecycle.test.ts.
