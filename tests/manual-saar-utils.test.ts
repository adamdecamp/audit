import test from 'node:test';
import assert from 'node:assert/strict';
import { manualSaarPrefill } from '../app/lib/manual-saar-utils.ts';

test('uses the SAAR filename first for identity and organization and the form for email', () => {
  const result = manualSaarPrefill('Brown_Jacob_(LM)_GEN_SAAR_26AUG2026.pdf', {
    fillable: true,
    identity: { last: 'Wrong', first: 'Person', middle: 'A' },
    organization: 'GOV',
    email: 'jacob.brown@example.mil'
  });
  assert.deepEqual(result, {
    last: 'Brown',
    first: 'Jacob',
    middle: 'A',
    organization: 'LM',
    email: 'jacob.brown@example.mil',
    identitySource: 'filename',
    identityConflict: { filename: 'Brown, Jacob', form: 'Wrong, Person' },
    organizationSource: 'filename',
    emailSource: 'form'
  });
});

test('falls back to fillable SAAR fields when filename identity and organization are unavailable', () => {
  const result = manualSaarPrefill('request.pdf', {
    fillable: true,
    identity: { last: 'Shaw', first: 'Vivian', middle: 'R' },
    organization: 'Boeing',
    email: 'vivian.shaw@example.mil'
  });
  assert.deepEqual(result, {
    last: 'Shaw',
    first: 'Vivian',
    middle: 'R',
    organization: 'Boeing',
    email: 'vivian.shaw@example.mil',
    identitySource: 'form',
    identityConflict: undefined,
    organizationSource: 'form',
    emailSource: 'form'
  });
});

test('does not treat reserved evidence tokens as a filename identity', () => {
  const result = manualSaarPrefill('GEN_USER_(LM)_SAAR_26AUG2026.pdf', {
    fillable: true,
    identity: { last: 'Brown', first: 'Jacob' },
    organization: 'LM',
    email: 'jacob.brown@example.mil'
  });
  assert.equal(result.last, 'Brown');
  assert.equal(result.first, 'Jacob');
  assert.equal(result.identitySource, 'form');
});

test('uses the embedded PDF filename for a generically named ZIP and ignores template placeholders', () => {
  const result = manualSaarPrefill(
    'upload.zip',
    { fillable: true, email: 'jill.smith@example.mil' },
    'Smith_Jill_(GOV)_PRIV_admin_SAAR_26AUG2026.pdf'
  );
  assert.equal(result.last, 'Smith');
  assert.equal(result.first, 'Jill');
  assert.equal(result.organization, 'GOV');
  assert.equal(result.email, 'jill.smith@example.mil');
  const template = manualSaarPrefill('Last_First_(Org)_GEN_SAAR_26AUG2026.pdf', {
    fillable: true,
    identity: { last: 'Taylor', first: 'Alex' },
    organization: 'LM'
  });
  assert.equal(template.last, 'Taylor');
  assert.equal(template.first, 'Alex');
  assert.equal(template.organization, 'LM');
});

test('a form number in the filename is not read as a name: the SAAR form names the user', () => {
  const result = manualSaarPrefill('DD2875_Lee_05DEC2026.pdf', {
    fillable: true,
    identity: { last: 'Lee', first: 'Dana' },
    organization: 'CTR',
    email: 'dana.lee@example.com'
  });
  assert.equal(result.last, 'Lee');
  assert.equal(result.first, 'Dana');
  assert.equal(result.identitySource, 'form');
  assert.equal(result.identityConflict, undefined);
});

test('a filename name that differs from the SAAR form is kept and the difference is reported', () => {
  const result = manualSaarPrefill('Smith_John_(GOV)_GEN_SAAR_05DEC2026.pdf', {
    fillable: true,
    identity: { last: 'Doe', first: 'Jane' },
    organization: 'GOV'
  });
  assert.equal(result.last, 'Smith');
  assert.equal(result.first, 'John');
  assert.equal(result.identitySource, 'filename');
  assert.deepEqual(result.identityConflict, {
    filename: 'Smith, John',
    form: 'Doe, Jane'
  });
  const same = manualSaarPrefill("O'Neil_Mary_(GOV)_GEN_SAAR_05DEC2026.pdf", {
    fillable: true,
    identity: { last: 'ONeil', first: 'mary' },
    organization: 'GOV'
  });
  assert.equal(same.identitySource, 'filename');
  assert.equal(same.identityConflict, undefined);
});
