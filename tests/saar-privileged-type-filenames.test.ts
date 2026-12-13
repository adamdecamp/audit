import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalEvidenceFilename,
  canonicalManualEvidenceFilename,
  evidenceFilenamePassesStorageGate,
  saarFilenamePrivilegedType,
  saarLabelFromFilename,
  validateNewUserSaarFilename
} from '../app/lib/filename-utils.ts';
import { buildTrackerFilename } from '../app/application/document-renamer-utils.ts';

// A privileged type with a space or other punctuation ("Domain Admin") must be written into a SAAR filename in a
// form the PRIV reader can read back; otherwise the SAAR is stored under a name AUDIT no longer reads as Privileged.

test('a multi-word privileged type is written with hyphens', () => {
  assert.equal(saarFilenamePrivilegedType('Domain Admin'), 'DOMAIN-ADMIN');
  assert.equal(saarFilenamePrivilegedType(' domain_admin '), 'DOMAIN-ADMIN');
  assert.equal(saarFilenamePrivilegedType('S-DTA'), 'S-DTA');
  assert.equal(saarFilenamePrivilegedType('SA'), 'SA');
  assert.equal(saarFilenamePrivilegedType(''), '');
});

test('a hyphenated privileged type in a SAAR filename is read back as that type', () => {
  const filename = 'Brown_Jacob_(LM)_PRIV_DOMAIN-ADMIN_SAAR_26AUG2026.pdf';
  assert.deepEqual(saarLabelFromFilename(filename), {
    role: 'PRIV',
    privilegedType: 'DOMAIN-ADMIN'
  });
  assert.deepEqual(validateNewUserSaarFilename(filename), {
    valid: true,
    identity: { last: 'Brown', first: 'Jacob' },
    organization: 'LM',
    role: 'Privileged',
    privilegedTypes: ['DOMAIN-ADMIN']
  });
  assert.equal(canonicalEvidenceFilename(filename, 'LM'), filename);
  assert.equal(evidenceFilenamePassesStorageGate(filename, 'LM'), true);
  // Single-word types read as before, including a type run into the SAAR marker.
  assert.deepEqual(saarLabelFromFilename('Brown_Jacob_(LM)_PRIV_DTA_SAAR_26AUG2026.pdf'), {
    role: 'PRIV',
    privilegedType: 'DTA'
  });
  assert.deepEqual(saarLabelFromFilename('Brown_Jacob_(LM)_PRIV_DTASAAR_26AUG2026.pdf'), {
    role: 'PRIV',
    privilegedType: 'DTA'
  });
});

test('a SAAR chosen for a Domain Admin user is stored under a name that reads back as Privileged', () => {
  const stored = canonicalManualEvidenceFilename({
    filename: 'scan 26AUG2026.pdf',
    kind: 'SAAR',
    last: 'Brown',
    first: 'Jacob',
    organization: 'LM',
    role: 'PRIV',
    privilegedType: 'Domain Admin'
  });
  assert.equal(stored, 'Brown_Jacob_(LM)_PRIV_DOMAIN-ADMIN_SAAR_26AUG2026.pdf.zip');
  assert.deepEqual(saarLabelFromFilename(stored!), {
    role: 'PRIV',
    privilegedType: 'DOMAIN-ADMIN'
  });
});

test('the Document Renamer names a Domain Admin SAAR so it reads back as Privileged', () => {
  const name = buildTrackerFilename({
    kind: 'SAAR',
    last: 'Brown',
    first: 'Jacob',
    organization: 'LM',
    date: '2026-08-26',
    role: 'PRIV',
    privilegedType: 'Domain Admin'
  });
  assert.equal(name, 'Brown_Jacob_(LM)_PRIV_DOMAIN-ADMIN_SAAR_26AUG2026.pdf');
  assert.deepEqual(saarLabelFromFilename(name!), { role: 'PRIV', privilegedType: 'DOMAIN-ADMIN' });
});

test('a privileged type of hyphens and punctuation is named quickly and stays within 80 characters', () => {
  const started = performance.now();
  assert.equal(saarFilenamePrivilegedType('-'.repeat(100000) + 'x'), 'X');
  assert.equal(saarFilenamePrivilegedType('-'.repeat(100000)), '');
  assert.ok(performance.now() - started < 1000);
  assert.equal(saarFilenamePrivilegedType('A'.repeat(90)), 'A'.repeat(80));
  assert.equal(saarFilenamePrivilegedType(`${'A'.repeat(79)} BB`), 'A'.repeat(79));
});
