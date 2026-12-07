import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeOperatorFullName,
  operatorIdentityLabel,
  validateOperatorFullName
} from '../app/lib/operator-identity.ts';
import { launcherHeaders } from '../app/infrastructure/launcher-session-client.ts';

test('operator identity combines the local full name with the verified Windows alias', () => {
  assert.equal(
    operatorIdentityLabel('EXAMPLE\\jdoe', '  Jordan   Doe  '),
    'Jordan Doe (EXAMPLE\\jdoe)'
  );
  assert.equal(operatorIdentityLabel('EXAMPLE\\jdoe', ''), 'EXAMPLE\\jdoe');
});

test('operator full names are bounded and normalized without accepting control-only input', () => {
  assert.equal(normalizeOperatorFullName('Jordan\r\nDoe'), 'Jordan Doe');
  assert.equal(validateOperatorFullName('Jordan Doe').valid, true);
  assert.equal(validateOperatorFullName('1').valid, false);
  assert.equal(validateOperatorFullName('7'.repeat(101)).valid, false);
});

test('operator registration preserves content type and authenticated launcher session headers', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __trackerSessionToken: 'clean-install-session', __trackerSessionId: 'startup-lease' }
  });
  try {
    const headers = launcherHeaders({ 'Content-Type': 'application/json' });
    assert.equal(headers.get('Content-Type'), 'application/json');
    assert.equal(headers.get('X-AUDIT-Session-Token'), 'clean-install-session');
    assert.equal(headers.get('X-AUDIT-Lease-Session'), 'startup-lease');
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
