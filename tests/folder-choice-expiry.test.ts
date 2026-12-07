import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readPageSource } from './page-source.ts';
import { codeMatch, codeIndex } from './code-match.ts';

// A chosen folder is held by the launcher for 10 minutes. If a confirmation dialog stays open longer, the final confirm
// is refused and nothing is mapped, so the open session must stay as it was.
const page = readPageSource(),
  start = codeIndex(page, 'async function mapFolder('),
  mapping = page.slice(start, codeIndex(page, 'async function scan(', start));

test('an expired or reused folder choice is refused by the launcher and maps nothing', () => {
  const program = readFileSync(new URL('../portable-launcher/Program.cs', import.meta.url), 'utf8');
  assert.match(program, /DateTime\.UtcNow - pending\.CreatedUtc <= TimeSpan\.FromMinutes\(10\)/);
  assert.match(
    program,
    /That folder choice expired or was already used\. Choose the folder again\./
  );
});

test('the app treats the folder as accepted only after the launcher confirms it', () => {
  assert.ok(start >= 0);
  const confirm = mapping.slice(
    codeIndex(mapping, 'const confirmFolder=async()=>{'),
    // It ends where the portable-host branch begins; its own body now holds `};` from an object spread.
    codeIndex(
      mapping,
      'if(trackerWindow().__portableHost)',
      codeIndex(mapping, 'const confirmFolder=async()=>{')
    )
  );
  assert.ok(
    codeIndex(confirm, 'portableRequest(h,`select-confirm') < codeIndex(confirm, 'accepted=true'),
    'a refused confirm leaves accepted false'
  );
  codeMatch(mapping, /if\(!accepted\)return;/, 'and an unaccepted folder leaves the session alone');
});
