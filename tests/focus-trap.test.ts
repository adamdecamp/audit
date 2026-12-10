import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { codeMatch, codeDoesNotMatch, codeMatchAll, codePattern } from './code-match.ts';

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
    const start = css.indexOf(`${selector}{`),
      end = start < 0 ? -1 : css.indexOf('}', start),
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
  const layers = [...css.matchAll(/z-index:(\d+)/g)].map(match => Number(match[1]));
  assert.ok(
    Math.max(...layers) <= layer('.notification-center'),
    'no layer is set above the notification center'
  );
});

// How the focus trap and AccessibleModal move Tab, Escape, and focus (the newest screen acts, Tab loops through the
// screen and its notifications, focus is pulled back and given back on closing) is checked by rendering them in
// tests/focus-trap-behavior.test.ts and tests/accessible-modal.test.ts. What stays here is how screens use them.
test('screens use the focus trap the way their purpose needs, and notifications stay reachable', () => {
  const trap = readFileSync(new URL('../hooks/useFocusTrap.ts', directory), 'utf8');
  codeMatch(
    trap,
    /import \{visibleControls\} from '\.\.\/components\/AccessibleModal\.tsx';/,
    'both use the same definition of a focusable control'
  );
  // Escape closes only the Sync PDF preview, not the Sync review underneath it.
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
  // The trap never steps aside for another window: one that opens behind a lock must not take the keyboard.
  codeDoesNotMatch(
    trap,
    /otherDialog|closest\(/,
    'no rule lets focus stay in a window behind the screen'
  );
  codeMatch(
    trap,
    /if\(!traps\.length\)\{document\.removeEventListener\('keydown',onKeyDown,true\);document\.removeEventListener\('focusin',onFocusIn\)\}/
  );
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
});
