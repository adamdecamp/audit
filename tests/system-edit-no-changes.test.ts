import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readPageSource } from './page-source.ts';
import { codeMatch } from './code-match.ts';

const modal = readFileSync(new URL('../app/components/SystemsModal.tsx', import.meta.url), 'utf8');

test('saving an unchanged information system reports that, instead of saying it was updated', () => {
  const page = readPageSource();
  codeMatch(page, /async function updateInformationSystem\(next:SystemRecord\):Promise<boolean>\{/);
  codeMatch(page, /if\(systemEditIsUnchanged\(previous,updated\)\)return false;/);
  codeMatch(page, /setSystems\(nextSystems\);return true;/);
  codeMatch(modal, /onEdit:\(system:SystemRecord\)=>Promise<boolean\|void>/);
  codeMatch(modal, /const changed=await onEdit\(\{/);
  codeMatch(
    modal,
    /setMessage\(changed===false\?`\$\{oneLine\(editName\)\} has no changes to save\.`:`\$\{oneLine\(editName\)\} was updated\.`\)/
  );
});
