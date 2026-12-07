import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultRequirementPolicy,
  type RequirementPolicy
} from '../app/domain/requirement-policy.ts';
import {
  digitalSignatureNotice,
  individualNotificationBody,
  notificationBody,
  notificationWordingFor,
  signedDocumentsNotice
} from '../app/application/notification-utils.ts';

const signing = (kinds: string[], extra: Partial<RequirementPolicy> = {}): RequirementPolicy => ({
  ...defaultRequirementPolicy,
  ...extra,
  requirements: defaultRequirementPolicy.requirements.map(requirement =>
    kinds.includes(requirement.kind)
      ? { ...requirement, signatureRequired: true as const }
      : requirement
  )
});

test('a notice says plainly when the system requires the requested document to be signed', () => {
  const wording = notificationWordingFor([signing(['User Agreement'])]);
  assert.deepEqual(wording.signed, ['User Agreement']);
  const body = notificationBody('Missing', 'User Agreement', wording);
  assert.match(
    body,
    /The User Agreement must be digitally signed\. A copy without a digital signature cannot be accepted\./
  );
  assert.ok(
    body.indexOf(digitalSignatureNotice) < body.indexOf('must be digitally signed'),
    'it follows the general signing advice'
  );
  assert.doesNotMatch(
    notificationBody(
      'Missing',
      'User Agreement',
      notificationWordingFor([defaultRequirementPolicy])
    ),
    /must be digitally signed/,
    'without the setting, nothing more is said'
  );
  assert.doesNotMatch(
    notificationBody('Missing', 'DoD Cyber Cert', wording),
    /must be digitally signed/
  );
});

test('a draft to several systems names only the documents every one of them requires signed', () => {
  const wording = notificationWordingFor([
    signing(['User Agreement', '8140 Cert Memo']),
    signing(['User Agreement'])
  ]);
  assert.deepEqual(wording.signed, ['User Agreement']);
  assert.equal(
    notificationWordingFor([signing(['User Agreement']), defaultRequirementPolicy]).signed,
    undefined,
    'a type only some systems require signed is not stated'
  );
});

test('a multi-item draft names each signed document once, in the names the system shows', () => {
  const policy = signing(['User Agreement', '8140 Cert Memo'], {
    typeLabels: [{ kind: 'User Agreement', label: 'Rules of Behavior' }]
  });
  const body = individualNotificationBody(
    [
      { state: 'Missing', requirement: 'User Agreement' },
      { state: 'Overdue', requirement: '8140 Cert Memo' },
      { state: 'Overdue', requirement: 'DoD Cyber Cert' }
    ],
    1,
    notificationWordingFor([policy])
  );
  assert.match(
    body,
    /The Rules of Behavior and 8140 Cert Memo must be digitally signed\. Copies without a digital signature cannot be accepted\./
  );
  assert.equal(body.split('must be digitally signed').length - 1, 1);
  assert.equal(signedDocumentsNotice(['DoD Cyber Cert'], notificationWordingFor([policy])), '');
});
