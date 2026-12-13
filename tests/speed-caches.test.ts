import assert from 'node:assert/strict';
import test from 'node:test';
import {
  daysUntilDueFor,
  directoryStatusFor,
  evidenceDateFor,
  statusFor
} from '../app/application/user-status-utils.ts';
import { sha256Digest } from '../app/application/pdf-check-handler.ts';
import { fileTokenList } from '../app/lib/filename-utils.ts';
import { waitForIdle } from '../app/lib/idle-wait.ts';
import { registerSystemRequirementPolicies } from '../app/domain/user-requirements.ts';
import { decodeRequirementPolicy } from '../app/domain/requirement-policy.ts';
import type { UserRecord } from '../app/domain/tracker-models.ts';

// Synthetic data only.
const user = (overrides: Partial<UserRecord> = {}): UserRecord => ({
  id: 'u1',
  systemId: 's1',
  organization: 'GOV',
  affiliatedOrganizations: [],
  last: 'Shaw',
  first: 'Vivian',
  middle: '',
  email: 'vivian.shaw@example.test',
  disabled: false,
  roles: ['General'],
  privilegedTypes: [],
  privilegedUsernames: [],
  artifacts: [
    { kind: 'User Agreement', filename: 'Shaw_Vivian_(GOV)_User_Agreement_01JAN2026.pdf' }
  ],
  changes: [],
  ...overrides
});
const day = (date: Date | undefined) => date?.toISOString().slice(0, 10);

test('cached evidence dates follow every input that decides them', () => {
  const asOf = new Date('2026-12-10T12:00:00Z'),
    first = user(),
    date = evidenceDateFor(first, 'User Agreement', asOf);
  assert.equal(day(date), '2026-01-01');
  assert.equal(evidenceDateFor(first, 'User Agreement', asOf)?.getTime(), date?.getTime());
  evidenceDateFor(first, 'User Agreement', asOf)!.setFullYear(1999);
  assert.equal(
    evidenceDateFor(first, 'User Agreement', asOf)?.getTime(),
    date?.getTime(),
    'callers get a copy'
  );
  assert.equal(statusFor(first, 'DoD Cyber Cert', asOf), 'Missing');

  const updated = {
    ...first,
    artifacts: [
      ...first.artifacts,
      { kind: 'User Agreement', filename: 'Shaw_Vivian_(GOV)_User_Agreement_01DEC2026.pdf' }
    ]
  };
  assert.equal(day(evidenceDateFor(updated, 'User Agreement', asOf)), '2026-12-01');

  // A future-dated file counts once its day arrives, so the cache is per day.
  const future = user({
    artifacts: [
      { kind: 'User Agreement', filename: 'Shaw_Vivian_(GOV)_User_Agreement_20DEC2026.pdf' }
    ]
  });
  assert.equal(evidenceDateFor(future, 'User Agreement', asOf), undefined);
  assert.equal(
    day(evidenceDateFor(future, 'User Agreement', new Date('2026-12-20T12:00:00Z'))),
    '2026-12-20'
  );

  // Disabling a user changes which SAARs count.
  const saar = user({
    artifacts: [{ kind: 'SAAR', filename: 'Shaw_Vivian_(GOV)_DISABLED_GEN_SAAR_01MAR2026.pdf' }]
  });
  assert.equal(evidenceDateFor(saar, 'SAAR', asOf), undefined);
  saar.disabled = true;
  assert.equal(
    day(evidenceDateFor(saar, 'SAAR', asOf)),
    '2026-03-01',
    'a disabled user is judged again'
  );
});

test('a record changed in place is judged again', () => {
  const asOf = new Date('2026-12-10T12:00:00Z'),
    record = user();
  assert.equal(day(evidenceDateFor(record, 'User Agreement', asOf)), '2026-01-01');
  record.artifacts.push({
    kind: 'User Agreement',
    filename: 'Shaw_Vivian_(GOV)_User_Agreement_02FEB2026.pdf'
  });
  assert.equal(day(evidenceDateFor(record, 'User Agreement', asOf)), '2026-02-02');
  record.artifacts[1] = {
    kind: 'User Agreement',
    filename: 'Shaw_Vivian_(GOV)_User_Agreement_03MAR2026.pdf'
  };
  assert.equal(day(evidenceDateFor(record, 'User Agreement', asOf)), '2026-03-03');
  record.artifacts.length = 0;
  assert.equal(evidenceDateFor(record, 'User Agreement', asOf), undefined);
});

test('a change to the system evidence types is judged again', () => {
  const asOf = new Date('2026-12-10T12:00:00Z'),
    record = user({
      artifacts: [{ kind: 'Badge Training', filename: 'Shaw_Vivian_(GOV)_BDG_TRN_01MAY2026.pdf' }]
    });
  try {
    registerSystemRequirementPolicies([{ id: 's1' }]);
    assert.equal(evidenceDateFor(record, 'Badge Training', asOf), undefined);
    registerSystemRequirementPolicies([
      {
        id: 's1',
        requirementPolicy: decodeRequirementPolicy({
          requirements: [
            { kind: 'SAAR', audience: 'All Users' },
            { kind: 'Badge Training', audience: 'All Users', renewalMonths: 12 }
          ],
          customTypes: [{ name: 'Badge Training', code: 'BDG_TRN' }]
        })!
      }
    ]);
    assert.equal(day(evidenceDateFor(record, 'Badge Training', asOf)), '2026-05-01');
  } finally {
    registerSystemRequirementPolicies([]);
  }
});

test('status, due days and directory status agree with the cached date', () => {
  const asOf = new Date('2026-12-10T12:00:00Z'),
    soon = user({
      artifacts: [
        { kind: 'User Agreement', filename: 'Shaw_Vivian_(GOV)_User_Agreement_20DEC2025.pdf' }
      ]
    });
  assert.equal(statusFor(soon, 'User Agreement', asOf), 'Current');
  assert.equal(typeof daysUntilDueFor(soon, 'User Agreement', asOf), 'number');
  assert.equal(directoryStatusFor(soon, 'User Agreement', asOf), 'Due Within 30 Days');
});

test('the PDF digest is unchanged by skipping the copy', async () => {
  const bytes = new TextEncoder().encode('%PDF-1.7 synthetic'),
    shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
  shared.set(bytes);
  assert.equal(await sha256Digest(bytes), await sha256Digest(shared));
  assert.equal(
    await sha256Digest(bytes.subarray(1)),
    await sha256Digest(shared.subarray(1)),
    'views keep their range'
  );
  assert.equal(
    await sha256Digest(new TextEncoder().encode('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});

test('the filename cache drops its oldest entry at the limit instead of emptying', () => {
  const kept = 'Shaw_Vivian_(GOV)_User_Agreement_01JAN2026.pdf',
    tokens = fileTokenList(kept);
  for (let index = 0; index < 100_050; index++) fileTokenList(`Synthetic_${index}_Note.pdf`);
  assert.deepEqual(
    fileTokenList(kept),
    tokens,
    'an evicted name is parsed again to the same result'
  );
  assert.deepEqual(fileTokenList('Synthetic_100049_Note.pdf'), [
    'SYNTHETIC',
    '100049',
    'NOTE',
    'PDF'
  ]);
});

test('waitForIdle resolves once the browser is idle and resolves false when the check is abandoned', async () => {
  assert.equal(await waitForIdle(new AbortController().signal), true);
  const stopped = new AbortController();
  stopped.abort();
  assert.equal(await waitForIdle(stopped.signal), false);
  const later = new AbortController(),
    pending = waitForIdle(later.signal);
  later.abort();
  assert.equal(await pending, false);
});
