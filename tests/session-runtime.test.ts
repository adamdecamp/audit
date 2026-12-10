import test from 'node:test';
import assert from 'node:assert/strict';
import {
  changeSessionValue,
  createSessionRuntime,
  recordProcessing
} from '../app/services/session-runtime.ts';

test('each page gets its own runtime, starting idle at the time it opened', () => {
  const first = createSessionRuntime(1_000),
    second = createSessionRuntime(2_000);
  assert.equal(first.lastActivity.current, 1_000);
  assert.equal(first.processingRunning.current, false);
  assert.equal(first.mappingRestoreStarted.current, false);
  assert.equal(first.syncAbort.current, null);
  first.committedStateHashes.current.set('system-1', 'hash');
  first.pendingSyncBySystem.current.set('system-1', {} as never);
  assert.equal(second.committedStateHashes.current.size, 0, 'committed hashes are per page');
  assert.equal(second.pendingSyncBySystem.current.size, 0, 'Sync reviews are per page');
  assert.notEqual(first.syncDigests.current, second.syncDigests.current);
});

test('a session value reports whether it changed, so a guard runs its work once', () => {
  const started = createSessionRuntime(0).mappingRestoreStarted;
  assert.equal(changeSessionValue(started, true), true);
  assert.equal(started.current, true);
  assert.equal(changeSessionValue(started, true), false, 'the second attempt is refused');
});

test('the idle clock restarts when processing ends', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 5_000 });
  const runtime = createSessionRuntime(1_000);
  recordProcessing(runtime, false);
  assert.equal(runtime.lastActivity.current, 1_000, 'without work, the clock does not move');
  recordProcessing(runtime, true);
  assert.equal(runtime.processingRunning.current, true);
  assert.equal(runtime.lastActivity.current, 1_000, 'starting work does not move it');
  t.mock.timers.tick(60_000);
  recordProcessing(runtime, false);
  assert.equal(runtime.processingRunning.current, false);
  assert.equal(runtime.lastActivity.current, 65_000, 'finishing work restarts it');
});
