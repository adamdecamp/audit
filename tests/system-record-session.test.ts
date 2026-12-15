import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDirectory, type MemoryFile, asDirectoryHandle } from './memory-directory.ts';
import {
  decodeRequirementPolicy,
  defaultRequirementPolicy,
  type RequirementPolicy
} from '../app/domain/requirement-policy.ts';
import type { SystemRecord } from '../app/domain/tracker-models.ts';
import type { SystemRecordContext } from '../app/services/system-record-session.ts';

// Editing an information system, run through the page's system-record service with a stub page context and an
// in-memory system folder. The stub records what the service saves and which page state it sets.

// Storage writes renew the browser session lease, which reads its session id from the window.
(globalThis as { window?: unknown }).window = { __trackerSessionId: 'test-session' };
const { systemRoots, trackerWindow } = await import('../app/services/storage-session.ts');
const { createSystemRecordSession } = await import('../app/services/system-record-session.ts');

const alpha: SystemRecord = {
    id: 'system-1',
    name: 'Atlas',
    type: 'GSS',
    organization: 'LM',
    archived: false,
    organizationContacts: [
      { id: 'contact-1', organization: 'LM', position: 'ISSM', name: 'Pat Lee', methods: [] }
    ]
  },
  bravo: SystemRecord = {
    id: 'system-2',
    name: 'Bravo',
    type: 'GSS',
    organization: 'GD',
    archived: false
  };

const customPolicy = (name: string, code: string): RequirementPolicy =>
  decodeRequirementPolicy({
    requirements: [
      { kind: 'SAAR', audience: 'All Users' },
      { kind: name, audience: 'All Users', renewalMonths: 12 }
    ],
    customTypes: [{ name, code }]
  })!;

/** A system-record service over the given systems, with system-1 mapped to an in-memory folder and in use. */
function systemRecords(systems: SystemRecord[]) {
  const root = new MemoryDirectory('SYSTEM');
  systemRoots().clear();
  systemRoots().set('system-1', asDirectoryHandle(root));
  trackerWindow().__activeSystemId = 'system-1';
  const page = { systems, saved: [] as SystemRecord[][], root };
  const context: Partial<SystemRecordContext> = {
    systems,
    users: [],
    setSystems: value => {
      page.systems = typeof value === 'function' ? value(page.systems) : value;
    },
    writeSystemManifest: async (_root, _systemId, nextSystems) => {
      page.saved.push(nextSystems ?? []);
      return { saved: '', backup: '', unchanged: false };
    }
  };
  const service = createSystemRecordSession(context as SystemRecordContext);
  return { service, page };
}

const auditActions = (root: MemoryDirectory) => {
  const logs = root.at('System/Audit Logs');
  return logs instanceof MemoryDirectory
    ? [...logs.children.values()].flatMap(file =>
        (file as MemoryFile)
          .text()
          .split('\n')
          .filter(Boolean)
          .map(line => (JSON.parse(line) as { action: string }).action)
      )
    : [];
};

test('saving an unchanged information system saves nothing and says so', async () => {
  const { service, page } = systemRecords([alpha, bravo]);
  assert.equal(await service.updateInformationSystem({ ...alpha }), false);
  assert.deepEqual(page.saved, []);
  assert.deepEqual(auditActions(page.root), []);
  assert.equal(page.systems[0], alpha);
});

test('an edited information system is saved, recorded in the audit log, and shown', async () => {
  const { service, page } = systemRecords([alpha, bravo]);
  assert.equal(await service.updateInformationSystem({ ...alpha, name: 'Atlas 2' }), true);
  assert.deepEqual(
    page.saved.map(systems => systems.map(system => system.name)),
    [['Atlas 2', 'Bravo']]
  );
  assert.deepEqual(auditActions(page.root), ['EDIT SYSTEM: name Atlas to Atlas 2']);
  assert.equal(page.systems[0].name, 'Atlas 2');
});

test('an edit that leaves out the organization contacts keeps the saved ones', async () => {
  const { service, page } = systemRecords([alpha, bravo]);
  await service.updateInformationSystem({
    ...alpha,
    organizationContacts: undefined,
    name: 'Atlas 2'
  });
  assert.deepEqual(page.systems[0].organizationContacts, alpha.organizationContacts);
});

test('requirements equal to the built-in rules are not stored as a copy', async () => {
  const { service, page } = systemRecords([alpha, bravo]);
  await service.updateInformationSystem({
    ...alpha,
    name: 'Atlas 2',
    requirementPolicy: decodeRequirementPolicy(defaultRequirementPolicy)
  });
  assert.equal(Object.hasOwn(page.systems[0], 'requirementPolicy'), false);
  await service.updateInformationSystem({
    ...page.systems[0],
    requirementPolicy: customPolicy('Building Badge', 'BADGE')
  });
  assert.deepEqual(page.systems[0].requirementPolicy?.customTypes, [
    { name: 'Building Badge', code: 'BADGE' }
  ]);
});

test('a custom type whose code means another type in another system is refused', async () => {
  const { service, page } = systemRecords([
    alpha,
    { ...bravo, requirementPolicy: customPolicy('Badge Training', 'BADGE') }
  ]);
  await assert.rejects(
    service.updateInformationSystem({
      ...alpha,
      requirementPolicy: customPolicy('Building Badge', 'BADGE')
    }),
    /The filename code BADGE already means Badge Training in Bravo/
  );
  assert.deepEqual(page.saved, []);
});

test('a new custom code inside a built-in name is refused, but a code already saved is kept', async () => {
  const { service } = systemRecords([alpha, bravo]);
  await assert.rejects(
    service.updateInformationSystem({
      ...alpha,
      requirementPolicy: customPolicy('Badge Training', 'Cyber')
    }),
    /is part of the built-in name/
  );
  const saved = { ...alpha, requirementPolicy: customPolicy('Badge Training', 'Cyber') },
    { service: savedService } = systemRecords([saved, bravo]);
  assert.equal(await savedService.updateInformationSystem({ ...saved, name: 'Atlas 2' }), true);
});
