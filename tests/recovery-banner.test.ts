import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { RecoveryCenterController, RecoveryStatus } from '../app/hooks/useRecoveryCenter.ts';

// The Recovery Center banner: what the background check counts, and the banner that opens the Recovery Center.

const { recoveryAttentionOf } = await import('../app/hooks/useRecoveryCenter.ts');
const { RecoveryCenterLayer } = await import('../app/components/OperationalPanels.tsx');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

const retry = (
  key: string,
  state: 'pending' | 'deferred' | 'damaged',
  action = 'sync-apply',
  organization = 'LM'
) => ({ key, action, organization, message: 'Share unreachable.', attempts: 1, state });
const status = (
  retryQueue: ReturnType<typeof retry>[],
  run: RecoveryStatus['recoveryRun'] = null
) =>
  ({
    recoveryRun: run,
    retryQueue,
    pendingRetries: retryQueue.filter(item => item.state === 'pending').length,
    automaticDeletion: false
  }) as RecoveryStatus;

test('pending and damaged retries count, set-aside ones do not, and a damaged run record counts once', () => {
  assert.equal(recoveryAttentionOf(status([])), null, 'nothing to report shows no banner');
  assert.equal(recoveryAttentionOf(status([retry('a', 'deferred')])), null);
  assert.deepEqual(
    recoveryAttentionOf(
      status([
        retry('a', 'pending'),
        retry('b', 'damaged', 'evidence-move', 'GOV'),
        retry('c', 'deferred'),
        retry('d', 'pending')
      ])
    ),
    { count: 3, actions: ['sync-apply', 'evidence-move'], organizations: ['LM', 'GOV'] }
  );
  assert.equal(recoveryAttentionOf(status([], { state: 'damaged' }))?.count, 1);
  assert.equal(recoveryAttentionOf(status([], { state: 'completed' })), null);
});

test('the banner says how many actions did not finish and opens the Recovery Center', () => {
  const opened: string[] = [];
  const controller = {
    open: false,
    attention: { count: 2, actions: ['sync-apply'], organizations: ['LM'] },
    show: async () => void opened.push('show')
  } as unknown as RecoveryCenterController;
  render(h(RecoveryCenterLayer, { recovery: controller, canWrite: true, onRetrySync: () => {} }));
  const banner = document.querySelector('.recovery-banner')!;
  assert.equal(banner.getAttribute('role'), 'status');
  assert.match(
    banner.textContent!,
    /^2 actions did not finishsync-apply for LM\. They are kept safely/
  );
  fireEvent.click(screen.getByRole('button', { name: 'Open Recovery Center' }));
  assert.deepEqual(opened, ['show']);
  cleanup();
  render(
    h(RecoveryCenterLayer, {
      recovery: { ...controller, attention: null } as RecoveryCenterController,
      canWrite: true,
      onRetrySync: () => {}
    })
  );
  assert.ok(!document.querySelector('.recovery-banner'), 'no banner when nothing is waiting');
});

test('the background check reads only the recovery state, stays quiet on failure, and runs again when its key changes', async () => {
  const { useRecoveryCenter } = await import('../app/hooks/useRecoveryCenter.ts');
  const { act } = await import('@testing-library/react');
  let answer: unknown = status([retry('a', 'pending')]),
    seen: RecoveryCenterController | undefined;
  const asked: string[] = [];
  const request = async (action: string) => {
    asked.push(action);
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer), {
      headers: { 'Content-Type': 'application/json' }
    });
  };
  const errors: string[] = [];
  function Probe({ checkKey }: { checkKey?: string }) {
    seen = useRecoveryCenter({
      request,
      checkKey,
      canWrite: true,
      operator: 'Operator',
      applicationVersion: '0',
      ruleSetVersion: '0',
      onManifestRestored: async () => undefined,
      onAudit: async () => undefined,
      onError: async context => (errors.push(context), context)
    });
    return null;
  }
  const settle = () => act(async () => await new Promise(resolve => setTimeout(resolve, 0)));
  const view = render(h(Probe, { checkKey: undefined }));
  await settle();
  assert.deepEqual(asked, [], 'no check while Sync runs or before a session is active');
  view.rerender(h(Probe, { checkKey: 's1|full' }));
  await settle();
  assert.deepEqual(asked, ['recovery']);
  assert.equal(seen!.attention?.count, 1);
  assert.equal(seen!.open, false, 'the check never opens the Recovery Center');
  answer = new Error('Share unreachable.');
  view.rerender(h(Probe, { checkKey: undefined }));
  view.rerender(h(Probe, { checkKey: 's1|full' }));
  await settle();
  assert.equal(seen!.attention, null, 'a failed read shows no banner');
  assert.deepEqual(errors, [], 'and reports nothing');
});
