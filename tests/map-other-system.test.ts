import assert from 'node:assert/strict';
import test from 'node:test';
import { readPageSource } from './page-source.ts';

// Map Folder for a system other than the open one used to switch the active system without publishing the open system's
// workspace or releasing its editor lease, so other operators stayed locked out of it and its changes sat unpublished.
// Leaving the open system, and doing so only after the new folder is confirmed, is run in tests/folder-mapping.test.ts.
const page = readPageSource();

test('switching systems takes the same steps as mapping another system’s folder', () => {
  const select = page.slice(
    page.indexOf('async function selectInformationSystem('),
    page.indexOf('async function selectInformationSystem(') + 2000
  );
  assert.match(
    select,
    /FULL ACCESS SYSTEM SWITCH: local workspace published before leaving system/,
    'the same steps switching systems already takes'
  );
});
