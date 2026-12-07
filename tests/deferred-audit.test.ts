import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch } from './code-match.ts';

// An action for a system whose folder is not mapped yet used to be dropped from the audit log while being reported as
// written. It is now held and written to that system's log once its folder is mapped.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const session = read('../app/services/storage-session.ts'),
  storage = read('../app/services/system-storage.ts');

test('an audit action for a system without a mapped folder is held, not dropped', () => {
  codeMatch(
    session,
    /export const pendingAudits:\{systemId:string;action:string;atUtc:string\}\[\]=\[\];/
  );
  codeMatch(
    session,
    /if\(!h&&systemId&&cleanActions\.length\)\{const atUtc=new Date\(\)\.toISOString\(\);pendingAudits\.push\(\.\.\.cleanActions\.map\(action=>\(\{systemId,action,atUtc\}\)\)\);/
  );
  codeMatch(
    session,
    /if\(pendingAudits\.length>500\)pendingAudits\.splice\(0,pendingAudits\.length-500\)/,
    'the hold is bounded'
  );
});

test('ADD SYSTEM is recorded in the open system’s log and in the new system’s own log', () => {
  codeMatch(
    read('../app/components/SystemsModal.tsx'),
    /const id=uid\(\);setSystems\(\[\.\.\.systems,\{id,name:cleanName,[^}]*\}\]\);const added=`ADD SYSTEM: [^`]*`;\/\*[^*]*\*\/audit\(added\);audit\(added,id\);/
  );
});

test('held actions are written to that system’s log, with when they were taken, once its folder is mapped', () => {
  codeMatch(
    storage,
    /export async function flushPendingAudits\(systemId:string\)\{if\(!rootFor\(systemId\)\)return;const mine=pendingAudits\.filter\(item=>item\.systemId===systemId\);/
  );
  assert.match(
    storage,
    /`\$\{item\.action\} \(taken \$\{item\.atUtc\}, before the system folder was mapped\)`/
  );
  codeMatch(
    storage,
    /\)\)pendingAudits\.unshift\(\.\.\.mine\)\}/,
    'a failed write keeps them for the next mapping'
  );
  codeMatch(
    storage,
    /export async function flushPendingErrorReports\(systemId:string\)\{void flushPendingAudits\(systemId\);/,
    'every place that maps or restores a folder already calls this'
  );
});
