import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch } from './code-match.ts';
import { MemoryDirectory, type MemoryFile, asDirectoryHandle } from './memory-directory.ts';
import { appendAudits, pendingAudits, systemRoots } from '../app/services/storage-session.ts';
import { flushPendingErrorReports } from '../app/services/system-storage.ts';

// An action for a system whose folder is not mapped yet used to be dropped from the audit log while being reported as
// written. It is now held and written to that system's log once its folder is mapped. These tests run the audit
// writer against an in-memory system folder.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const reset = () => {
  pendingAudits.splice(0);
  systemRoots().clear();
};

/** The audit entries written to a system folder, oldest first. */
const auditEntries = (root: MemoryDirectory) => {
  const logs = root.at('System/Audit Logs');
  if (!(logs instanceof MemoryDirectory)) return [];
  return [...logs.children.values()].flatMap(file =>
    (file as MemoryFile)
      .text()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { action: string; sequence: number })
  );
};

/** Maps the folder and waits until the held actions it triggers are written. */
async function mapFolder(systemId: string, root: MemoryDirectory | FileSystemDirectoryHandle) {
  systemRoots().set(systemId, root instanceof MemoryDirectory ? asDirectoryHandle(root) : root);
  await flushPendingErrorReports(systemId);
  // Audit writes for one system run in order, so an empty write queued now settles after the held ones.
  await appendAudits([], systemId);
}

test('an audit action for a system without a mapped folder is held, not dropped', async () => {
  reset();
  assert.equal(await appendAudits(['ADD USER: Doe, Jane'], 'system-1'), true);
  assert.deepEqual(
    pendingAudits.map(({ systemId, action }) => ({ systemId, action })),
    [{ systemId: 'system-1', action: 'ADD USER: Doe, Jane' }]
  );
  assert.ok(!Number.isNaN(Date.parse(pendingAudits[0].atUtc)));
  reset();
});

test('the hold keeps only the newest 500 actions', async () => {
  reset();
  await appendAudits(
    Array.from({ length: 510 }, (_, index) => `ACTION ${index}`),
    'system-1'
  );
  assert.equal(pendingAudits.length, 500);
  assert.equal(pendingAudits[0].action, 'ACTION 10');
  assert.equal(pendingAudits.at(-1)?.action, 'ACTION 509');
  reset();
});

test('ADD SYSTEM is recorded in the open system’s log and in the new system’s own log', () => {
  codeMatch(
    read('../app/components/SystemsModal.tsx'),
    /const id=uid\(\);setSystems\(\[\.\.\.systems,\{id,name:cleanName,[^}]*\}\]\);const added=`ADD SYSTEM: [^`]*`;\/\*[^*]*\*\/audit\(added\);audit\(added,id\);/
  );
});

test('held actions are written to that system’s log, with when they were taken, once its folder is mapped', async () => {
  reset();
  await appendAudits(['ADD USER: Doe, Jane'], 'system-1');
  await appendAudits(['ADD USER: Roe, Rick'], 'system-2');
  const heldAt = pendingAudits[0].atUtc,
    root = new MemoryDirectory('SYSTEM');
  await mapFolder('system-1', root);
  assert.deepEqual(
    auditEntries(root).map(entry => entry.action),
    [`ADD USER: Doe, Jane (taken ${heldAt}, before the system folder was mapped)`]
  );
  assert.deepEqual(
    pendingAudits.map(item => item.systemId),
    ['system-2'],
    'another system’s actions stay held'
  );
  reset();
});

test('held actions stay held when the mapped folder cannot be written', async () => {
  reset();
  await appendAudits(['ADD USER: Doe, Jane'], 'system-1');
  const unwritable = {
    kind: 'directory',
    name: 'SYSTEM',
    getDirectoryHandle: async () => {
      throw new Error('The shared folder refused the write.');
    },
    getFileHandle: async () => {
      throw new Error('The shared folder refused the write.');
    }
  } as unknown as FileSystemDirectoryHandle;
  const consoleError = console.error;
  console.error = () => {};
  try {
    await mapFolder('system-1', unwritable);
  } finally {
    console.error = consoleError;
  }
  assert.deepEqual(
    pendingAudits.map(item => item.action),
    ['ADD USER: Doe, Jane']
  );
  reset();
});
