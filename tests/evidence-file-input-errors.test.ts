import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch } from './code-match.ts';
import { readEvidenceStorageSource } from './page-source.ts';

// Choosing a file that cannot be evidence in a User Record (too large, not a readable PDF, or not nameable for this user)
// is an input problem: it is shown so another file can be chosen, not written to the error report and audit log.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const storage = readEvidenceStorageSource(),
  modal = read('../app/components/UserModal.tsx');

test('manual evidence selection reports a wrong file as InputError', () => {
  const start = storage.indexOf('export async function validateManualEvidenceSelection('),
    check = storage.slice(start, storage.indexOf('export async function storeEvidence(', start));
  assert.ok(start >= 0);
  codeMatch(check, /if\(source\.size>evidenceFileLimit\)throw new InputError\(/);
  codeMatch(check, /inspected=asInputError\(\(\)=>inspectEvidenceBytes\(source\.name,bytes\)\)/);
  codeMatch(check, /if\(!canonicalName\)throw new InputError\(`Document Renamer could not produce/);
  assert.match(
    check,
    /could not be inspected within two minutes/,
    'a read timeout stays an operational failure'
  );
});

test('User Record shows a wrong file as a warning without an error report or audit entry', () => {
  for (const handler of ['upload validation failed for', 'Updated SAAR validation failed for'])
    codeMatch(
      modal,
      new RegExp(
        `\\}catch\\(error\\)\\{if\\(error instanceof InputError\\)\\{notify\\(error\\.message,'warning','Check the Selected File'\\);return\\}await showOperationalError\\(\`[^\`]*${handler}`
      )
    );
});
