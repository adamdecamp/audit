import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch } from './code-match.ts';

const source = readFileSync(
  new URL('../app/components/MessageAutomation.tsx', import.meta.url),
  'utf8'
);

test('notifications count users that no draft can reach', () => {
  codeMatch(
    source,
    /withoutEmail=notices\.filter\(notice=>!validEmail\(notice\.user\.email\.trim\(\)\)\)\.length/
  );
  assert.match(source, /\$\{withoutEmail\} without a valid Official Email, not in any draft/);
});

test('each listed user without a valid Official Email is marked Not in a Draft', () => {
  codeMatch(source, /\{n\.user\.email\|\|'No Official Email'\}/);
  codeMatch(source, /\{!validEmail\(n\.user\.email\.trim\(\)\)&&<span>Not in a Draft<\/span>\}/);
});

test('a user excluded by an exception shows the same email and organization details as the other rows', () => {
  codeMatch(
    source,
    /<small>\{user\.email\|\|'No Official Email'\} · \{user\.organization\} · Exception through \{calendarDateLabel\(item\.expiresOn\)\}<\/small>/
  );
});
