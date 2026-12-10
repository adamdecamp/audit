import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { decodeWorkspaceStatusResponse } from '../app/infrastructure/portable-contracts.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

import { readPageSource } from './page-source.ts';

const page = readPageSource();
const launcher = readFileSync(new URL('../portable-launcher/Program.cs', import.meta.url), 'utf8');
const launcherSession = readFileSync(
  new URL('../app/infrastructure/launcher-session-client.ts', import.meta.url),
  'utf8'
);

test('workspace status decoder accepts the bounded local preflight contract', () => {
  const hash = 'a'.repeat(64),
    result = decodeWorkspaceStatusResponse({
      noChanges: true,
      stateHash: hash,
      databaseChangePending: false,
      pendingEvidenceCount: 0,
      interruptedRecovery: false,
      evidenceWorkPending: false,
      saved: '2026-10-19T12:00:00.000Z',
      backup: '2026-10-19T12:00:00.000Z'
    });
  assert.equal(result.noChanges, true);
  assert.equal(result.stateHash, hash);
  assert.equal(result.databaseChangePending, false);
  assert.equal(result.pendingEvidenceCount, 0);
  assert.equal(result.interruptedRecovery, false);
  assert.equal(result.evidenceWorkPending, false);
  assert.equal(result.saved, '2026-10-19T12:00:00.000Z');
  assert.equal(result.backup, '2026-10-19T12:00:00.000Z');
});

test('workspace status decoder rejects malformed and contradictory status records', () => {
  const hash = 'b'.repeat(64),
    base = {
      noChanges: false,
      stateHash: hash,
      databaseChangePending: false,
      pendingEvidenceCount: 1,
      interruptedRecovery: false,
      evidenceWorkPending: true,
      saved: '2026-10-19T12:00:00.000Z',
      backup: '2026-10-19T12:00:00.000Z'
    };
  assert.throws(() => decodeWorkspaceStatusResponse({ ...base, stateHash: 'bad' }), /state hash/i);
  assert.throws(
    () => decodeWorkspaceStatusResponse({ ...base, pendingEvidenceCount: -1 }),
    /pendingEvidenceCount|pending evidence/i
  );
  assert.throws(
    () => decodeWorkspaceStatusResponse({ ...base, pendingEvidenceCount: 1.5 }),
    /pendingEvidenceCount|pending evidence/i
  );
  assert.throws(
    () => decodeWorkspaceStatusResponse({ ...base, noChanges: true, databaseChangePending: true }),
    /no changes|contradict/i
  );
  assert.throws(
    () => decodeWorkspaceStatusResponse({ ...base, evidenceWorkPending: false }),
    /evidence work|contradict/i
  );
});

// Local status before publication, the hash-only preflight body, no-op returns without any shared action, the phases,
// and file progress are checked by running publication in tests/workspace-publication-portable.test.ts.
test('the loopback launcher exposes the local-only workspace status operation', () => {
  assert.match(
    launcher,
    /action == "workspace-status"[\s\S]*?WorkspaceStatus/,
    'The loopback launcher must expose the local-only status operation.'
  );
});

test('Session Commit no longer uses the former catch-all phase', () => {
  const commit = page.slice(
    page.indexOf('async function commitSession'),
    page.indexOf('async function logOff')
  );
  codeDoesNotMatch(
    commit,
    /Checking for Pending Changes/,
    'The former catch-all phase must not conceal network publication work.'
  );
});

test('Session Commit owns a renewable long-operation hold until its final result', () => {
  // The order of the idle guard, launcher hold, and publication is checked by running Commit in
  // tests/session-lifecycle.test.ts.
  codeMatch(
    launcherSession,
    /setInterval\(\(\)=>void setLauncherLongOperation\(true,true\),30\*1000\)/,
    'A slow publication must renew its launcher hold.'
  );
  codeMatch(
    launcherSession,
    /window\.clearInterval\(keepalive\);void setLauncherLongOperation\(false,true\)/,
    'Finishing Commit must release its launcher hold.'
  );
});

test('Session Commit queue wait matches its long-running transport window', () => {
  const policy = readFileSync('portable-launcher/LauncherPolicy.cs', 'utf8');
  const request = readFileSync('app/infrastructure/portable-storage-request.ts', 'utf8');
  assert.match(
    policy,
    /String\.Equals\(action, "workspace-publish"[\s\S]*?4 \* 60 \* 60 \* 1000/,
    'The launcher must not reject Session Commit after the ordinary two-minute mutation queue wait.'
  );
  codeMatch(
    request,
    /stage==='scan'\|\|stage==='rework-retention'\|\|stage==='sync-pipeline'\|\|stage==='workspace-publish'\?4\*60\*60\*1000/,
    'The browser transport must remain open for the same long Session Commit window.'
  );
});

test('logoff rechecks local evidence after a clean manual commit even when React state is unchanged', () => {
  const shutdown = page.slice(
    page.indexOf('async function publishForShutdown'),
    page.indexOf('async function releaseLeaseForShutdown')
  );
  codeMatch(
    shutdown,
    /const queued=await runQueuedEvidenceMoves\(root,systemId\),result=await withOperationTimeout\(signal=>publishSystemWorkspace\(root,systemId,queued\.systems,queued\.users,signal\)/,
    'Every shutdown path must run queued file moves, then enter the same local preflight used by manual Session Commit.'
  );
  codeDoesNotMatch(
    shutdown,
    /stateHash[\s\S]*?return\{performed:false/,
    'A matching browser state hash must not bypass the local evidence check.'
  );
});
