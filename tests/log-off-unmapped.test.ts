import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readPageSource } from './page-source.ts';
import { codeMatch } from './code-match.ts';

// With no system folder mapped (a new workstation, or after the folder became unavailable) Log Off used to be disabled,
// leaving the operator no way to end the session except closing the window.
const header = readFileSync(
    new URL('../app/components/OperatorDashboardHeader.tsx', import.meta.url),
    'utf8'
  ),
  page = readPageSource();

test('Log Off is available while no folder is mapped', () => {
  codeMatch(
    header,
    /disabled=\{props\.syncRunning\|\|!\(active\|\|props\.sessionState==='unmapped'\)\} onClick=\{props\.onLogOff\}>Log Off</
  );
  codeMatch(page, /if\(sessionState!=='active'&&sessionState!=='unmapped'\)return;/);
});

test('with no folder mapped, Log Off publishes and releases nothing', () => {
  const start = page.indexOf('async function logOff('),
    logOff = page.slice(start, page.indexOf('async function ', start + 10));
  assert.ok(start >= 0);
  codeMatch(logOff, /if\(root&&systemId\)\{/, 'publication and lease release need a mapped folder');
});
