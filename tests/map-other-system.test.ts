import assert from 'node:assert/strict';
import test from 'node:test';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeIndex } from './code-match.ts';

// Map Folder for a system other than the open one used to switch the active system without publishing the open system's
// workspace or releasing its editor lease, so other operators stayed locked out of it and its changes sat unpublished.
const page = readPageSource(),
  start = codeIndex(page, 'async function mapFolder('),
  mapping = page.slice(start, codeIndex(page, 'async function scan(', start));

test('mapping another system’s folder publishes and releases the open system first, like switching systems', () => {
  assert.ok(start >= 0);
  const leave = mapping.slice(
    codeIndex(mapping, 'const leaveOpenSystem=async()=>{'),
    codeIndex(mapping, 'const confirmFolder=async()=>{')
  );
  codeMatch(
    leave,
    /previous!==targetSystemId&&sessionState==='active'\?rootFor\(previous\):undefined/,
    'only a different, open, mapped system is left'
  );
  assert.ok(
    codeIndex(leave, 'await publishSystemWorkspace(previousRoot,previous,systems,users)') <
      codeIndex(leave, 'await releaseLease(previousRoot,sessionId)'),
    'published before its lease is released'
  );
  assert.match(
    leave,
    /FULL ACCESS SYSTEM SWITCH: local workspace published before leaving system \$\{name\}/
  );
  assert.match(leave, /READ-ONLY SESSION SWITCH: leaving system \$\{name\}/);
});

test('the open system is left only after the new folder is confirmed, so a refusal leaves it untouched', () => {
  codeMatch(mapping, /accepted=true;await leaveOpenSystem\(\)\};/);
  codeMatch(
    mapping,
    /await confirmFolder\(\);mappedSystemId=current\.id;setSelected\(current\.id\)\}/,
    'a new, empty folder opens its system on screen too, as an existing folder already does'
  );
  codeMatch(
    mapping,
    /await confirmFolder\(\);mappedSystemId=stored\.id;[^}]*setSelected\(stored\.id\)/
  );
  const select = page.slice(
    codeIndex(page, 'async function selectInformationSystem('),
    codeIndex(page, 'async function selectInformationSystem(') + 2000
  );
  assert.match(
    select,
    /FULL ACCESS SYSTEM SWITCH: local workspace published before leaving system/,
    'the same steps switching systems already takes'
  );
});
