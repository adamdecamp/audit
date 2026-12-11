import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { installFakeLauncher, type FakeLauncher } from './fake-launcher.ts';
import type { SystemRecord, UserRecord } from '../app/domain/tracker-models.ts';

// Compliance Snapshot with "Email each organization" in the portable app: the report is stored and audited, and the
// Outlook draft for the organization's contacts carries the shared For Review subject.

const { ComplianceReportModal } = await import('../app/components/ComplianceReportModal.tsx');
const { systemRoots } = await import('../app/services/storage-session.ts');

const page = window as unknown as {
  __trackerSessionId?: string;
  __activeSystemId?: string;
  __portableHost?: boolean;
};
page.__trackerSessionId = 'test-session';
page.__activeSystemId = 'system-1';
page.__portableHost = true;

let launcher: FakeLauncher | undefined;
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  launcher?.restore();
  launcher = undefined;
  systemRoots().clear();
});

const atlas: SystemRecord = {
  id: 'system-1',
  name: 'Atlas',
  type: 'GSS',
  organization: 'LM',
  archived: false,
  organizationContacts: [
    {
      id: 'c1',
      organization: 'LM',
      position: 'ISSM',
      name: 'Pat Kim',
      methods: [{ type: 'Email', value: 'pat.kim@example.test' }]
    }
  ]
};
const brown = {
  id: '1',
  systemId: 'system-1',
  organization: 'LM',
  affiliatedOrganizations: [],
  last: 'Brown',
  first: 'Jacob',
  middle: '',
  email: 'brown@example.test',
  disabled: false,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: []
} as unknown as UserRecord;

const until = async (ready: () => boolean) => {
  for (let tries = 0; tries < 2000 && !ready(); tries++)
    await act(async () => await new Promise(resolve => setTimeout(resolve, 5)));
  assert.ok(ready(), 'timed out');
};

test('emailing an organization its Compliance Snapshot drafts it with the shared For Review subject', async () => {
  systemRoots().set('system-1', { kind: 'portable', systemId: 'system-1', name: 'SYSTEM' });
  launcher = installFakeLauncher('*', {
    'lease-renew': () => ({ renewed: true }),
    report: request => ({
      filename: request.query.get('filename'),
      saved: new Date().toISOString(),
      sha256: 'a'.repeat(64)
    }),
    'audit-batch': () => ({}),
    'outlook-draft': () => ({ operationId: 'op-1' })
  });
  const persisted: string[] = [];
  render(
    h(ComplianceReportModal, {
      systems: [atlas],
      users: [brown],
      preset: { systemIds: ['system-1'], organizations: ['LM'], emailing: true },
      persistSystem: async systemId => void persisted.push(systemId),
      onProcessing: () => undefined
    })
  );
  fireEvent.click(screen.getByRole('button', { name: 'Generate and Open 1 Outlook Draft' }));
  await until(() => launcher!.requests.some(request => request.action === 'outlook-draft'));
  const draft = launcher.requests.find(request => request.action === 'outlook-draft')!
    .body as Record<string, unknown>;
  assert.equal(draft.to, 'pat.kim@example.test');
  assert.equal(draft.subject, 'For Review — Atlas — Compliance Snapshot — LM');
  assert.deepEqual(persisted, ['system-1']);
});
