import assert from 'node:assert/strict';
import test from 'node:test';
import { relabelArtifactsForUserIdentity } from '../app/application/user-information-edit.ts';
import { saarLabelFromFilename } from '../app/lib/filename-utils.ts';

const base = {
  id: 'user-3',
  systemId: 'system-1',
  organization: 'GOV',
  affiliatedOrganizations: [],
  last: 'Shaw',
  first: 'Vivian',
  middle: '',
  email: 'vivian.shaw@example.test',
  disabled: false,
  roles: ['General', 'Privileged'],
  privilegedUsernames: ['vshaw.sa'],
  privilegedTypes: ['SA', 'DBA']
};

test('a name change keeps each SAAR label, privileged type and disabled marker', async () => {
  const artifacts = [
    {
      kind: 'SAAR',
      filename: 'Shaw_Vivian_(GOV)_GEN_SAAR_02FEB2026.pdf.zip',
      path: 'Organizations/GOV/GOV SAAR/Shaw_Vivian_(GOV)_GEN_SAAR_02FEB2026.pdf.zip'
    },
    {
      kind: 'SAAR',
      filename: 'Shaw_Vivian_(GOV)_PRIV_DBA_SAAR_03MAR2026.pdf.zip',
      path: 'Organizations/GOV/GOV SAAR/Shaw_Vivian_(GOV)_PRIV_DBA_SAAR_03MAR2026.pdf.zip'
    },
    {
      kind: 'SAAR',
      filename: 'Shaw_Vivian_(GOV)_PRIV_SA_SAAR_DISABLED_04APR2026.pdf.zip',
      path: 'Organizations/GOV/GOV SAAR/Shaw_Vivian_(GOV)_PRIV_SA_SAAR_DISABLED_04APR2026.pdf.zip'
    },
    {
      kind: 'DoD Cyber Cert',
      filename: 'Shaw_Vivian_(GOV)_DoD_Cyber_Cert_05MAY2026.pdf.zip',
      path: 'Organizations/GOV/GOV DoD Cyber Cert/Shaw_Vivian_(GOV)_DoD_Cyber_Cert_05MAY2026.pdf.zip'
    }
  ];
  const prior = { ...base, artifacts },
    next = { ...prior, last: 'Shaw-Lee' },
    targets: string[] = [];
  const result = await relabelArtifactsForUserIdentity(
    prior,
    next,
    async artifact => ({ path: artifact.path! }),
    async (_artifact, filename) => {
      targets.push(filename);
      return `Organizations/GOV/${filename}`;
    }
  );
  assert.equal(result.issues.length, 0);
  assert.deepEqual(targets, [
    'Shaw-Lee_Vivian_(GOV)_GEN_SAAR_02FEB2026.pdf.zip',
    'Shaw-Lee_Vivian_(GOV)_PRIV_DBA_SAAR_03MAR2026.pdf.zip',
    'Shaw-Lee_Vivian_(GOV)_PRIV_SA_SAAR_DISABLED_04APR2026.pdf.zip',
    'Shaw-Lee_Vivian_(GOV)_DoD_Cyber_Cert_05MAY2026.pdf.zip'
  ]);
});

test('a SAAR whose filename shows no label still takes it from the user roles', async () => {
  const prior = {
      ...base,
      roles: ['Privileged'],
      privilegedTypes: ['SA'],
      artifacts: [
        {
          kind: 'SAAR',
          filename: 'Shaw_Vivian_(GOV)_SAAR_02FEB2026.pdf.zip',
          path: 'Organizations/GOV/Shaw_Vivian_(GOV)_SAAR_02FEB2026.pdf.zip'
        }
      ]
    },
    next = { ...prior, organization: 'NAVY' },
    targets: string[] = [];
  await relabelArtifactsForUserIdentity(
    prior,
    next,
    async artifact => ({ path: artifact.path! }),
    async (_artifact, filename) => {
      targets.push(filename);
      return filename;
    }
  );
  assert.deepEqual(targets, ['Shaw_Vivian_(NAVY)_PRIV_SA_SAAR_02FEB2026.pdf.zip']);
});

test('the SAAR label is read from the filename', () => {
  assert.deepEqual(saarLabelFromFilename('Shaw_Vivian_(GOV)_GEN_SAAR_02FEB2026.pdf.zip'), {
    role: 'GEN'
  });
  assert.deepEqual(
    saarLabelFromFilename('Shaw_Vivian_(GOV)_PRIV_DBA_SAAR_DISABLED_03MAR2026.pdf.zip'),
    { role: 'PRIV', privilegedType: 'DBA' }
  );
  assert.equal(saarLabelFromFilename('Shaw_Vivian_(GOV)_SAAR_02FEB2026.pdf.zip'), undefined);
});
// The restore that removes the disabled marker is covered by disabled-saar-restore.test.ts.
