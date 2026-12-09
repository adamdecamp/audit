import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch } from './code-match.ts';

const modal = readFileSync(new URL('../app/components/SystemsModal.tsx', import.meta.url), 'utf8');

test('saving an unchanged information system reports that, instead of saying it was updated', () => {
  codeMatch(modal, /onEdit:\(system:SystemRecord\)=>Promise<boolean\|void>/);
  codeMatch(modal, /const changed=await onEdit\(\{/);
  codeMatch(
    modal,
    /setMessage\(changed===false\?`\$\{oneLine\(editName\)\} has no changes to save\.`:`\$\{oneLine\(editName\)\} was updated\.`\)/
  );
});
