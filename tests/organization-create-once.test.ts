import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch } from './code-match.ts';

const source = readFileSync(
  new URL('../app/components/OrganizationsModal.tsx', import.meta.url),
  'utf8'
);

test('Create Organization ignores a second Enter while the first create is running', () => {
  codeMatch(source, /async function create\(\)\{if\(creating\.current\)return;/);
  codeMatch(source, /creating\.current=true;setSaving\(true\)/);
  codeMatch(source, /finally\{creating\.current=false;setSaving\(false\)\}/);
});

test('a created organization is listed once', () => {
  codeMatch(
    source,
    /setOrganizations\(current=>current\.includes\(created\)\?current:\[\.\.\.current,created\]\.sort\(byName\)\)/
  );
});
