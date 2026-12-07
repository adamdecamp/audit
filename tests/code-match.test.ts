import assert from 'node:assert/strict';
import test from 'node:test';
import {
  codeDoesNotMatch,
  codeIncludes,
  codeIndex,
  codeMatch,
  codeMatchAll,
  codePattern
} from './code-match.ts';

test('a compact pattern matches the same code however Prettier lays it out', () => {
  codeMatch(
    "import { InputError } from '../lib/input-error.ts';",
    /import \{InputError\} from '\.\.\/lib\/input-error\.ts';/
  );
  codeMatch('const total = sum(\n  first,\n  second\n);', /const total=sum\(first,second\);/);
  codeMatch('items.map(item => item.id)', /items\.map\(item=>item\.id\)/);
  codeMatch(
    'if (ready) {\n  start();\n}',
    /if\(ready\)\{start\(\)\}/,
    'the semicolon Prettier adds before a brace'
  );
  codeMatch(
    '{open && (\n  <button type="button">\n    Close\n  </button>\n)}',
    /\{open&&<button type="button">Close<\/button>\}/,
    'the parentheses around multi-line JSX'
  );
  codeMatch(
    "Exception through{' '}\n{label}",
    /Exception through \{label\}/,
    "the {' '} that keeps a JSX space"
  );
  codeMatch(
    'first line\nsecond line',
    /first.*second/,
    'a wildcard may cross the line breaks formatting adds'
  );
});

test('it still requires every token, in order, and keeps words apart', () => {
  codeDoesNotMatch('const total = sum(second, first);', /sum\(first,second\)/);
  codeDoesNotMatch('returnvalue', /return value/, 'two words stay two words');
  codeDoesNotMatch('function foo()', /function fo\(/);
  codeDoesNotMatch('a = b', /a==b/);
  assert.equal(codePattern(/a=b/g).flags, 'g');
});

test('the string helpers find literal code whatever the layout', () => {
  const source = 'start();\nif (existing) {\n  stop();\n}\nif (existing) {\n  stop();\n}';
  assert.equal(codeIndex(source, 'if(existing){'), source.indexOf('if (existing)'));
  assert.equal(codeIndex(source, 'if(existing){', 10), source.lastIndexOf('if (existing)'));
  assert.equal(codeIndex(source, 'if(missing){'), -1);
  assert.ok(codeIncludes(source, 'stop();}'));
  assert.equal([...codeMatchAll(source, /stop\(\)/g)].length, 2);
});
