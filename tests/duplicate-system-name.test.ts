import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

const modal=readFileSync(new URL('../app/components/SystemsModal.tsx',import.meta.url),'utf8');

test('Add System refuses a name another information system already uses',()=>{
 // Two systems with one name cannot be told apart in reports, pickers, or audit entries.
 assert.match(modal,/existing=systems\.find\(system=>oneLine\(system\.name\)\.toUpperCase\(\)===cleanName\.toUpperCase\(\)\);if\(existing\)\{setMessage\(`An information system named \$\{existing\.name\} already exists\./);
 assert.ok(modal.indexOf('if(existing){')<modal.indexOf('setSystems([...systems,'),'the check runs before the system is added');
});
