import test from 'node:test';
import assert from 'node:assert/strict';
import { lastLogonActionSummary, lastLogonFromAudit } from '../app/application/last-logon-utils.ts';
import type { AuditEntry } from '../app/lib/audit-utils.ts';
import { decodeLastLogonRecord } from '../app/infrastructure/portable-contracts.ts';

function entry(sequence: number, actor: string, action: string): AuditEntry {
  return {
    version: 1,
    sequence,
    timestampUtc: `2026-10-27T10:00:${String(sequence).padStart(2, '0')}.000Z`,
    actor,
    action,
    previousHash: '0'.repeat(64),
    entryHash: '1'.repeat(64)
  };
}

test('last logon identifies the newest user and summarizes only that user actions', () => {
  const result = lastLogonFromAudit([
    entry(1, 'DOMAIN\\older', 'FULL ACCESS SESSION START: system opened'),
    entry(2, 'DOMAIN\\older', 'VERIFIED SYNC: 20 files'),
    entry(3, 'DOMAIN\\latest', 'READ-ONLY SESSION START: system opened'),
    entry(4, 'DOMAIN\\older', 'EDIT USER RECORD: should not count'),
    entry(5, 'DOMAIN\\latest', 'EXPORT CSV: filtered directory')
  ]);
  assert.equal(result.available, true);
  assert.equal(result.actor, 'DOMAIN\\latest');
  assert.equal(result.accessMode, 'Read-Only');
  assert.equal(result.actionCount, 1);
  assert.equal(result.reportActions, 1);
  assert.equal(result.userChanges, 0);
  assert.equal(lastLogonActionSummary(result), '1 report or communication action.');
});

test('action summary remains concise across categories and handles first use', () => {
  const result = lastLogonFromAudit([
    entry(1, 'DOMAIN\\operator', 'MAP SYSTEM FOLDER: Example'),
    entry(2, 'DOMAIN\\operator', 'VERIFIED SYNC: complete'),
    entry(3, 'DOMAIN\\operator', 'EDIT USER RECORD: updated email'),
    entry(4, 'DOMAIN\\operator', 'ARCHIVE EVIDENCE: old file')
  ]);
  assert.equal(
    lastLogonActionSummary(result),
    '1 sync or cleanup action, 1 user-record action and 1 evidence action.'
  );
  assert.equal(
    lastLogonActionSummary(lastLogonFromAudit([])),
    'No prior application logon is recorded for this information system.'
  );
});

test('errors and log-offs are not counted as actions, whatever their wording', () => {
  const result = lastLogonFromAudit([
    entry(1, 'DOMAIN\\operator', 'FULL ACCESS SESSION START: system opened'),
    entry(
      2,
      'DOMAIN\\operator',
      'ERROR: System folder mapping failed.; details To open it instead, use User Administration → Manage Systems.'
    ),
    entry(
      3,
      'DOMAIN\\operator',
      'FULL ACCESS OPERATOR LOG OFF: protected local status confirmed no pending database, evidence, or recovery changes'
    )
  ]);
  assert.equal(result.actionCount, 0);
  assert.equal(
    lastLogonActionSummary(result),
    'No recorded changes or exports followed that logon.'
  );
});

test('the last finished Sync is kept across logons, whoever ran it', () => {
  const result = lastLogonFromAudit([
    entry(1, 'DOMAIN\\a', 'MAP SYSTEM FOLDER: Example'),
    entry(2, 'DOMAIN\\a', 'DAILY SYNC FULL RESCAN: scope Entire System; no new evidence matches'),
    entry(3, 'DOMAIN\\b', 'MAP SYSTEM FOLDER: Example'),
    entry(4, 'DOMAIN\\b', 'LEGACY IMPORT APPLY: applied 3 independently verified artifact updates'),
    entry(5, 'DOMAIN\\a', 'FULL ACCESS SESSION START: system opened'),
    entry(6, 'DOMAIN\\a', 'SYNC DOCUMENT RENAMER: not a finished Sync')
  ]);
  assert.equal(result.actor, 'DOMAIN\\a');
  assert.equal(result.lastSyncUtc, '2026-10-27T10:00:04.000Z');
  assert.equal(
    lastLogonFromAudit([entry(1, 'x', 'MAP SYSTEM FOLDER: Example')]).lastSyncUtc,
    undefined
  );
});

test("the launcher's last Sync time is read when it is a real time and ignored otherwise", () => {
  const base = {
    available: false,
    actor: '',
    timestampUtc: '',
    accessMode: '',
    actionCount: 0,
    syncActions: 0,
    userChanges: 0,
    evidenceActions: 0,
    reportActions: 0,
    administrativeActions: 0
  };
  assert.equal(
    decodeLastLogonRecord({ ...base, lastSyncUtc: '2026-12-15T02:20:07.702Z' }).lastSyncUtc,
    '2026-12-15T02:20:07.702Z'
  );
  assert.equal(decodeLastLogonRecord({ ...base, lastSyncUtc: '' }).lastSyncUtc, undefined);
  assert.equal(decodeLastLogonRecord(base).lastSyncUtc, undefined);
});
