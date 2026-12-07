import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { readPageSource } from './page-source.ts';
import { codeMatch, codeDoesNotMatch } from './code-match.ts';

const page = readFileSync('app/page.tsx', 'utf8');
// The page plus the pop-up windows split out of it, where the confirmations now live.
const pageAndWindows = readPageSource();
const operatorHeader = readFileSync('app/components/OperatorDashboardHeader.tsx', 'utf8');
const chrome = `${page}\n${operatorHeader}`;
const styles = readFileSync('app/globals.css', 'utf8');
const guide = readFileSync('app/user-guide/page.tsx', 'utf8');
const modal = readFileSync('app/components/AccessibleModal.tsx', 'utf8');
const notifications = readFileSync('app/components/NotificationCenter.tsx', 'utf8');
const confirmations = readFileSync('app/components/ConfirmationCenter.tsx', 'utf8');
const history = readFileSync('app/hooks/useProcessingStatus.ts', 'utf8');
const directory = readFileSync('app/components/DirectoryHeader.tsx', 'utf8');

test('routine actions are separated from administration, reporting, and system tools', () => {
  assert.match(chrome, /daily-actions/);
  codeMatch(chrome, /<summary[^>]*>User Administration<\/summary>/);
  codeMatch(chrome, /<summary[^>]*>Reports &amp; Oversight<\/summary>/);
  codeMatch(chrome, /<summary[^>]*>System Tools<\/summary>/);
  assert.match(styles, /\.action-menu/);
  codeMatch(operatorHeader, /open=\{openMenu==='users'\}/);
  codeMatch(operatorHeader, /open=\{openMenu==='reports'\}/);
  codeMatch(operatorHeader, /open=\{openMenu==='tools'\}/);
  codeMatch(operatorHeader, /setOpenMenu\(null\);action\(\)/);
  codeMatch(
    operatorHeader,
    /event\.preventDefault\(\);setOpenMenu\(current=>current===menu\?null:menu\)/
  );
  codeDoesNotMatch(operatorHeader, /onToggle=/);
  codeMatch(operatorHeader, /document\.addEventListener\('pointerdown',outside\)/);
  codeMatch(operatorHeader, /document\.addEventListener\('focusin',outside\)/);
  codeMatch(operatorHeader, /event\.key==='Escape'/);
  assert.match(
    operatorHeader,
    /href="\/user-guide"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/
  );
});

test('local changes and the last five operations remain visible', () => {
  assert.match(chrome, /<SessionChangeIndicator summary=\{props\.sessionChanges\}/);
  codeMatch(page, /<LiveProcessingStatus source=\{processingLive\} history=\{operationHistory\}/);
  codeMatch(history, /\.slice\(0,5\)/);
  assert.match(page, /'workspace-status'/);
  codeMatch(
    page,
    /sessionState!=='active'\|\|!accessModeCanWrite\(accessMode\)\)\{queueMicrotask\(\(\)=>setSessionChangeSummary\(\{state:'unavailable'\}\)\);return\}/,
    'Read-Only Access never asks the launcher for local commit status, which it would refuse'
  );
});

test('dialogs trap focus, close with Escape, and restore focus', () => {
  assert.match(modal, /focusableSelector/);
  codeMatch(modal, /event\.key==='Escape'/);
  codeMatch(modal, /event\.key!=='Tab'/);
  assert.match(modal, /returnFocus\.current\?\.focus/);
  assert.match(page, /<AccessibleModal label="Choose Sync Scope"/);
  // Every pop-up window goes through AccessibleModal. Checked in every component file, not only the page, so a
  // hand-built window in a split-out file cannot slip past.
  const componentFiles = readdirSync('app/components').filter(name => name.endsWith('.tsx'));
  assert.ok(componentFiles.length > 20, 'the component files were read');
  for (const name of ['../page.tsx', ...componentFiles]) {
    const source = readFileSync(`app/components/${name}`, 'utf8');
    codeDoesNotMatch(
      source,
      /className="backdrop" onMouseDown/,
      `${name} builds its own closable backdrop`
    );
    // The legacy-workspace recovery prompt is deliberately blocking: it has no close control and must be answered.
    if (name !== 'LegacyWorkspaceRecoveryPanel.tsx')
      codeDoesNotMatch(
        source,
        /className="modal[" ]/,
        `${name} builds its own window instead of using AccessibleModal`
      );
  }
  codeMatch(
    readFileSync('app/components/OperationalPanels.tsx', 'utf8'),
    /recovery\.open&&<AccessibleModal label="Recovery Center" onClose=\{recovery\.close\}>/
  );
});

test('operator notices are nonblocking and blocking browser alerts are absent', () => {
  codeMatch(page, /<NotificationCenter\/>/);
  assert.match(notifications, /aria-label="Notifications"/);
  codeDoesNotMatch(page, /(?:window\.)?alert\(/);
});

test('directory choices persist without retaining the search text', () => {
  assert.match(page, /directoryPreferencesKey/);
  assert.match(page, /visibleColumnKinds/);
  // Columns are one-click toggle chips, and every filter stays visible (no pop-overs to hunt through).
  assert.match(directory, /className="column-chips" role="group"/);
  assert.match(directory, /aria-pressed=\{props\.visibleColumnKinds\.includes\(kind\)\}/);
  codeDoesNotMatch(directory, /<details/);
  assert.match(directory, /disabled=\{!anyActive\} onClick=\{props\.onReset\}/);
  const persisted =
    page.match(
      /localStorage\.setItem\(directoryPreferencesKey,JSON\.stringify\(\{([^}]*)\}\)\)/
    )?.[1] ?? '';
  codeDoesNotMatch(
    persisted,
    /\bquery\b/,
    'Free-text searches can contain PII and must remain session-only.'
  );
  assert.match(styles, /\.directory \.table-wrap th:nth-child\(1\)/);
});

test('high-impact operations use reviewed confirmation summaries', () => {
  codeMatch(pageAndWindows, /requestConfirmation\(\{title:`Delete \$\{system\.name\}\?`/);
  codeMatch(
    pageAndWindows,
    /requestConfirmation\(\{title:`Delete \$\{user\.last\}, \$\{user\.first\}\?`/
  );
  codeMatch(
    pageAndWindows,
    // The nested choice is written without grouping parentheses; codeMatch accepts them either way.
    /title:statusChange\?user\.disabled\?'Re-enable User':'Disable User':'Modify User Privileges'/
  );
  assert.match(confirmations, /confirmation-impact/);
});

test('read-only mode is unmistakable and documented', () => {
  assert.match(page, /read-only-mode/);
  assert.match(chrome, /className="read-only-banner"/);
  assert.match(styles, /\.read-only-mode/);
  assert.match(guide, /Dashboard Navigation and Status/);
  assert.match(guide, /Read-Only Access is identified by a persistent banner/);
});
