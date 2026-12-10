import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// A chosen folder is held by the launcher for 10 minutes. If a confirmation dialog stays open longer, the final confirm
// is refused and nothing is mapped, so the open session must stay as it was.

test('an expired or reused folder choice is refused by the launcher and maps nothing', () => {
  const program = readFileSync(new URL('../portable-launcher/Program.cs', import.meta.url), 'utf8');
  assert.match(program, /DateTime\.UtcNow - pending\.CreatedUtc <= TimeSpan\.FromMinutes\(10\)/);
  assert.match(
    program,
    /That folder choice expired or was already used\. Choose the folder again\./
  );
});

// The app treating the folder as accepted only after the launcher confirms it is run in
// tests/folder-mapping.test.ts.
