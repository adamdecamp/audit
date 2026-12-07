import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

// Removing an organization contact was the only action that asked through the browser's own confirm() box. It now uses
// the application's accessible confirmation dialog like every other destructive action.
const contacts = readFileSync(
  new URL('../app/components/OrganizationContacts.tsx', import.meta.url),
  'utf8'
);

test('removing an organization contact asks through the application confirmation dialog', () => {
  codeMatch(contacts, /import \{requestConfirmation\} from '\.\/ConfirmationCenter\.tsx';/);
  codeMatch(
    contacts,
    /const remove=async\(contact:OrganizationContact\)=>\{if\(await requestConfirmation\(\{title:`Remove \$\{contact\.position\} \$\{contact\.name\}\?`,[\s\S]*?confirmLabel:'Remove Contact',danger:true\}\)\)void save\(/
  );
  codeDoesNotMatch(contacts, /globalThis\.confirm|window\.confirm/);
  codeMatch(contacts, /onClick=\{\(\)=>void remove\(contact\)\}>Remove<\/button>/);
});
