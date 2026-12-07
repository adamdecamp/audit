import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch, codeDoesNotMatch, codeIndex, codeMatchAll, codePattern } from './code-match.ts';

// A screen that announces itself as a modal dialog must keep keyboard focus inside it. AccessibleModal does that
// itself; every other such screen must use the shared focus trap. Without it, Tab reaches the page behind a
// screen that is meant to block it, including the session lock.
const directory = new URL('../app/components/', import.meta.url);
const files = readdirSync(directory).filter(name => name.endsWith('.tsx'));
const read = (name: string) => readFileSync(new URL(name, directory), 'utf8');

test('every modal dialog outside AccessibleModal uses the shared focus trap on the element it announces', () => {
  assert.ok(files.length > 20, 'the component files were read');
  const screens: string[] = [];
  for (const name of files) {
    if (name === 'AccessibleModal.tsx') continue;
    const source = read(name),
      dialogs = [...codeMatchAll(source, /<div([^>]*)role="dialog" aria-modal="true"/g)];
    if (!dialogs.length) continue;
    codeMatch(
      source,
      /import \{useFocusTrap\} from '\.\.\/hooks\/useFocusTrap(?:\.ts)?';/,
      `${name} imports the focus trap`
    );
    const refs = new Set<string>();
    for (const dialog of dialogs) {
      const ref = codePattern(/ref=\{(\w+)\} tabIndex=\{-1\}/).exec(dialog[1])?.[1];
      assert.ok(ref, `${name} puts a ref and tabIndex on its modal dialog element`);
      refs.add(ref);
      screens.push(name);
    }
    for (const ref of refs)
      codeMatch(source, new RegExp(`useFocusTrap\\(${ref}[,)]`), `${name} traps focus in ${ref}`);
  }
  assert.equal(
    screens.length,
    7,
    'the identity gate, access gate, session lock, logon notice, two recovery panels, and the Sync PDF preview'
  );
  codeDoesNotMatch(
    files.map(read).join('\n'),
    /aria-modal="true"(?![^>]*>)|role="alertdialog"/,
    'no other kind of modal element exists'
  );
});

test('nothing can cover the session lock, and the full-window PDF preview stays above the windows it opens from', () => {
  const css = readFileSync(new URL('../globals.css', directory), 'utf8');
  // Found by plain text search rather than a pattern built from the selector, so no selector needs escaping.
  const layer = (selector: string) => {
    const start = codeIndex(css, `${selector}{`),
      end = start < 0 ? -1 : codeIndex(css, '}', start),
      match = end < 0 ? null : /z-index:(\d+)/.exec(css.slice(start, end));
    assert.ok(match, `${selector} has a layer`);
    return Number(match[1]);
  };
  const lock = layer('.session-lock'),
    preview = layer('.renamer-preview-overlay');
  // Notifications float above everything so a message is never hidden; every other layer is below the lock.
  for (const below of [
    '.backdrop',
    '.processing-panel.running',
    '.action-menu[open]',
    '.collision-preview-overlay',
    '.skip-link',
    '.access-mode-gate',
    '.last-logon-notice',
    '.renamer-preview-overlay'
  ])
    assert.ok(
      layer(below) < lock,
      `${below} (${layer(below)}) is below the session lock (${lock})`
    );
  assert.ok(lock < layer('.notification-center'));
  for (const below of [
    '.backdrop',
    '.collision-preview-overlay',
    '.action-menu[open]',
    '.skip-link'
  ])
    assert.ok(layer(below) < preview, `${below} is below the PDF preview`);
  const layers = [...codeMatchAll(css, /z-index:(\d+)/g)].map(match => Number(match[1]));
  assert.ok(
    Math.max(...layers) <= layer('.notification-center'),
    'no layer is set above the notification center'
  );
});

test('the focus trap keeps Tab and focus on the newest screen and its notifications, and gives focus back on closing', () => {
  const trap = readFileSync(new URL('../hooks/useFocusTrap.ts', directory), 'utf8'),
    modal = read('AccessibleModal.tsx');
  codeMatch(
    modal,
    /export const focusableSelector=/,
    'both use the same definition of a focusable control'
  );
  codeMatch(trap, /import \{visibleControls\} from '\.\.\/components\/AccessibleModal\.tsx';/);
  // An ordinary window gives Tab the same route: its own controls, then any notifications, then back.
  codeMatch(
    modal,
    /export const visibleControls=\(root:HTMLElement\)=>Array\.from\(root\.querySelectorAll<HTMLElement>\(controlSelector\)\)\.filter\(item=>item\.offsetParent!==null\);/
  );
  codeMatch(
    modal,
    /const area=document\.querySelector<HTMLElement>\('\.notification-center'\),active=document\.activeElement,inNotes=!!area&&area\.contains\(active\);if\(!dialog\.contains\(active\)&&!inNotes\)return;/
  );
  codeMatch(
    modal,
    /const own=visibleControls\(dialog\),notes=area\?visibleControls\(area\):\[\],group=inNotes\?notes:own,next=\(inNotes\?own:notes\)\.length\?\(inNotes\?own:notes\):group;/
  );
  codeMatch(
    modal,
    /if\(event\.shiftKey&&\(!group\.length\|\|active===group\[0\]\|\|active===dialog\)\)\{event\.preventDefault\(\);next\.at\(-1\)\?\.focus\(\)\}else if\(!event\.shiftKey&&\(!group\.length\|\|active===group\.at\(-1\)\)\)\{event\.preventDefault\(\);next\[0\]\?\.focus\(\)\}/
  );
  codeMatch(
    trap,
    /document\.addEventListener\('keydown',onKeyDown,true\)/,
    'it runs before the page handlers'
  );
  codeMatch(
    trap,
    /const topTrap=\(\)=>\[\.\.\.traps\]\.reverse\(\)\.find\(item=>!!item\.current&&item\.current\.isConnected\);/,
    'only the newest screen on screen acts'
  );
  // Escape belongs to the screen on top: it never reaches a window hidden behind a lock or gate, and it closes
  // only the Sync PDF preview, not the Sync review underneath it.
  codeMatch(trap, /if\(event\.key!=='Tab'&&event\.key!=='Escape'\)return;/);
  codeMatch(
    trap,
    /event\.preventDefault\(\);event\.stopPropagation\(\);escapeActions\.get\(trap\)\?\.\(\);return;/
  );
  codeMatch(
    read('SyncReview.tsx'),
    /useFocusTrap\(previewScreen,Boolean\(collisionPreview\.loading\|\|collisionPreview\.error\|\|collisionPreview\.url\),\(\)=>closeCollisionPreview\(\)\);/
  );
  for (const name of [
    'SessionPanels.tsx',
    'LastLogonNotice.tsx',
    'LegacyWorkspaceRecoveryPanel.tsx',
    'ReadOnlyRecoveryPanel.tsx'
  ])
    codeDoesNotMatch(
      read(name),
      /useFocusTrap\(\w+,[^)]/,
      `${name} must be answered, so Escape does nothing there`
    );
  codeMatch(
    trap,
    /if\(!inScreen&&!inNotes\)\{stay\(event\.shiftKey\?items\[items\.length-1\]:items\[0\]\);return\}/,
    'Tab from outside is pulled in'
  );
  codeMatch(
    trap,
    /if\(event\.shiftKey&&\(!group\.length\|\|active===group\[0\]\|\|active===container\)\)stay\(next\[next\.length-1\]\);\s*else if\(!event\.shiftKey&&\(!group\.length\|\|active===group\[group\.length-1\]\)\)stay\(next\[0\]\);/
  );
  // The trap never steps aside for another window: one that opens behind a lock must not take the keyboard.
  codeDoesNotMatch(
    trap,
    /otherDialog|closest\(/,
    'no rule lets focus stay in a window behind the screen'
  );
  codeMatch(
    trap,
    /document\.addEventListener\('focusin',onFocusIn\)/,
    'focus that lands outside is pulled back at once'
  );
  codeMatch(
    trap,
    /if\(!container\|\|!\(target instanceof Node\)\|\|container\.contains\(target\)\|\|notificationArea\(container\)\?\.contains\(target\)\)return;\s*\(visibleItems\(container\)\[0\]\?\?container\)\.focus\(\);/
  );
  // Notifications float above every screen, so the keyboard must reach them, including "View Details".
  assert.match(trap, /document\.querySelector<HTMLElement>\('\.notification-center'\)/);
  codeMatch(modal, /export const controlSelector=`\$\{focusableSelector\}, summary`;/);
  assert.match(
    read('NotificationCenter.tsx'),
    /<aside className="notification-center"/,
    'the notification area still has the name the trap looks for'
  );
  // Tab now passes through notifications on every loop, so one that had the focus must be able to close itself again.
  const notes = read('NotificationCenter.tsx');
  codeMatch(
    notes,
    /onFocus=\{\(\)=>hold\(item\.id,true\)\} onBlur=\{event=>\{const article=event\.currentTarget;if\(!article\.contains\(event\.relatedTarget\)&&!article\.querySelector\('details\[open\]'\)&&!article\.matches\(':hover'\)\)hold\(item\.id,false\)\}\}/,
    'the close timer resumes when focus leaves a notification'
  );
  codeMatch(
    notes,
    /onMouseLeave=\{event=>\{if\(!event\.currentTarget\.querySelector\('details\[open\]'\)&&!event\.currentTarget\.contains\(document\.activeElement\)\)hold\(item\.id,false\)\}\}/,
    'moving the mouse away does not close a notification that has the focus'
  );
  codeMatch(
    trap,
    /if\(opener\?\.isConnected&&\(!document\.activeElement\|\|document\.activeElement===document\.body\)\)opener\.focus\(\)/,
    'closing gives focus back unless something else took it'
  );
  codeMatch(
    trap,
    /if\(!traps\.length\)\{document\.removeEventListener\('keydown',onKeyDown,true\);document\.removeEventListener\('focusin',onFocusIn\)\}/
  );
});
