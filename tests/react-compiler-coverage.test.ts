import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

// The React Compiler lint skips a component it cannot analyze and then reports nothing for it, so a clean lint run
// does not show that Home was checked. An impure call added to Home's render must be reported.

const root = fileURLToPath(new URL('..', import.meta.url)),
  page = fileURLToPath(new URL('../app/page.tsx', import.meta.url));

test('the React lint analyzes Home', async () => {
  const source = readFileSync(page, 'utf8'),
    probe = '  void Math.random();\n',
    home = source.indexOf('export default function Home'),
    // The checkout may use CRLF line endings.
    at = home + source.slice(home).search(/\r?\n {2}return \(\r?\n/);
  assert.ok(home >= 0 && at > home, 'Home renders with a top-level return');
  const [result] = await new ESLint({ cwd: root }).lintText(
    source.slice(0, at) + '\n' + probe + source.slice(at),
    { filePath: page }
  );
  assert.ok(
    result.messages.some(message => message.ruleId === 'react-hooks/purity'),
    `Home was not analyzed: ${result.messages.map(message => message.ruleId ?? message.message).join(', ') || 'no findings'}`
  );
});
