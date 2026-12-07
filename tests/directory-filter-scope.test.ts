import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { codeMatch, codeIndex } from './code-match.ts';

const page = readFileSync(new URL('../app/page.tsx', import.meta.url), 'utf8');

test('a remembered Directory filter the selected system does not offer counts as All', () => {
  codeMatch(page, /\[orgFilterChoice,setOrgFilter\]=useState\('All organizations'\)/);
  codeMatch(
    page,
    /const orgFilter=orgFilterChoice==='All organizations'\|\|orgs\.includes\(orgFilterChoice\)\?orgFilterChoice:'All organizations'/
  );
  codeMatch(
    page,
    /affiliationFilter=affiliationFilterChoice==='All affiliated organizations'\|\|affiliatedOrganizations\.some\(/
  );
  codeMatch(
    page,
    /privTypeFilter=privTypeFilterChoice==='All privileged user types'\|\|privilegedTypes\.some\(type=>privilegedTypeMatches\(type,privTypeFilterChoice\)\)/
  );
  // The choice itself is remembered, so it applies again on a system that offers it.
  codeMatch(
    page,
    /orgFilter:orgFilterChoice,affiliationFilter:affiliationFilterChoice,roleFilter,privTypeFilter:privTypeFilterChoice/
  );
  // The effective values are defined after the option lists and before the Directory filters use them.
  assert.ok(
    codeIndex(page, 'const orgFilter=') > codeIndex(page, 'privilegedTypes=useMemo(') &&
      codeIndex(page, 'const orgFilter=') < codeIndex(page, 'const visible=useMemo(')
  );
  codeMatch(
    page,
    /artifactFilter=artifactFilterChoice==='All artifacts'\|\|evidenceKindsFor\(effectiveSelected\)\.includes\(artifactFilterChoice\)\?artifactFilterChoice:'All artifacts'/,
    'another system’s custom type counts as All'
  );
  codeMatch(page, /artifactFilter:artifactFilterChoice,rowsPerPage/);
});
