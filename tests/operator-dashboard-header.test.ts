import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, type ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SystemRecord } from '../app/domain/tracker-models.ts';

// The dashboard header and toolbar, rendered in a jsdom page: the brand, the daily actions each access mode offers,
// the read-only banner, the system picker, the three action menus, and the Session menu.

const { OperatorDashboardHeader } = await import('../app/components/OperatorDashboardHeader.tsx');
type Props = ComponentProps<typeof OperatorDashboardHeader>;

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

const atlas: SystemRecord = {
  id: 'system-1',
  name: 'Atlas',
  type: 'GSS',
  organization: 'LM',
  archived: false
};
const retired: SystemRecord = { ...atlas, id: 'system-2', name: 'Retired', archived: true };

/** Renders the header for a mapped, active Full Access session, changed by `props`; records each action it runs. */
function open(props: Partial<Props> = {}) {
  const ran: string[] = [];
  const action = (name: string) => () => void ran.push(name);
  const all: Props = {
    dark: false,
    onToggleTheme: action('theme'),
    accessMode: 'full',
    sessionState: 'active',
    syncRunning: false,
    canWrite: true,
    portableHost: true,
    systems: [atlas, retired],
    system: atlas,
    selectedSystemId: 'system-1',
    folderName: 'ATLAS',
    version: '9.9.9',
    syncText: 'Sync',
    pendingCleanupCount: 0,
    storageStatus: 'healthy',
    sessionChanges: { state: 'clean' },
    onMap: action('map'),
    onSync: action('sync'),
    onStopSync: action('stop sync'),
    onCleanup: action('clean up'),
    onCommit: action('commit'),
    onLogOff: action('log off'),
    onSelectSystem: id => void ran.push(`select ${id}`),
    onManageSystems: action('manage systems'),
    onManageOrganizations: action('manage organizations'),
    onContacts: action('contacts'),
    onArchivedSystems: action('archived systems'),
    onUnarchive: action('unarchive'),
    onOperatorDirectory: action('operator directory'),
    onReconciliation: action('reconciliation'),
    onLastResults: action('last results'),
    onAuditLog: action('audit log'),
    onOpenWorkspace: action('open workspace'),
    onColorScheme: action('color scheme'),
    onRestore: action('restore'),
    onComplianceSnapshot: action('compliance snapshot'),
    onSwitchAccess: action('switch access'),
    ...props
  };
  const view = render(h(OperatorDashboardHeader, all));
  return { ...view, ran };
}

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const hasButton = (name: string | RegExp) => !!screen.queryByRole('button', { name });
const menu = (name: string) =>
  screen.getByText(name, { selector: 'summary' }).closest('details') as HTMLDetailsElement;
const openMenus = () =>
  [...document.querySelectorAll('details')]
    .filter(item => item.open)
    .map(item => item.querySelector('summary')!.textContent);

test('the header names the application, its edition, and its logo, and opens the guide in a new tab', () => {
  open();
  const title = screen.getByRole('heading', { level: 1 });
  assert.equal(title.textContent, 'A.U.D.I.T.');
  assert.equal(title.nextElementSibling?.textContent, 'Multi-System');
  assert.ok(screen.getByText('Automated User Data Integration and Tracking'));
  const logo = screen.getByRole('img');
  assert.equal(logo.getAttribute('src'), '/audit-icon.png');
  assert.match(logo.getAttribute('alt')!, /verified document under a magnifying glass/);
  const guide = screen.getByRole('link', { name: 'User Guide' });
  assert.equal(guide.getAttribute('href'), '/user-guide');
  assert.equal(guide.getAttribute('target'), '_blank');
  assert.equal(guide.getAttribute('rel'), 'noopener noreferrer');
});

test('one action menu opens at a time, and choosing an item closes it and runs the action', () => {
  const run = open();
  // The menu opens itself, so the browser's own toggle of the details element is stopped.
  assert.equal(fireEvent.click(screen.getByText('User Administration')), false);
  assert.deepEqual(openMenus(), ['User Administration']);
  fireEvent.click(screen.getByText('Reports & Oversight'));
  assert.deepEqual(openMenus(), ['Reports & Oversight']);
  fireEvent.click(screen.getByText('Reports & Oversight'));
  assert.deepEqual(openMenus(), [], 'clicking an open menu closes it');
  fireEvent.click(screen.getByText('System Tools'));
  assert.equal(
    menu('System Tools').querySelector('summary')!.getAttribute('aria-expanded'),
    'true'
  );
  fireEvent.click(button('Color Scheme'));
  assert.deepEqual(openMenus(), []);
  assert.deepEqual(run.ran, ['color scheme']);
});

test('an open menu closes on a click or focus elsewhere, and on Escape', () => {
  open();
  const elsewhere = button('Sync');
  for (const leave of [
    () => fireEvent.pointerDown(elsewhere),
    () => fireEvent.focusIn(elsewhere),
    () => fireEvent.keyDown(document, { key: 'Escape' })
  ]) {
    fireEvent.click(screen.getByText('User Administration'));
    fireEvent.pointerDown(button('Manage Systems'));
    assert.deepEqual(openMenus(), ['User Administration'], 'a click inside keeps it open');
    leave();
    assert.deepEqual(openMenus(), []);
  }
});

test('Escape from a menu item gives focus back to the menu button', () => {
  open();
  fireEvent.click(screen.getByText('User Administration'));
  button('Manage Systems').focus();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  assert.deepEqual(openMenus(), []);
  assert.equal(document.activeElement?.textContent, 'User Administration');
});

test('Full Access offers the daily actions and every menu item', () => {
  const run = open({ pendingCleanupCount: 3 });
  assert.equal(
    screen.getByText('Full Access', { selector: '.access-mode-badge' }).textContent,
    'Full Access'
  );
  for (const [name, ran] of [
    ['Map System Folder', 'map'],
    ['Sync', 'sync'],
    ['Clean Up (3)', 'clean up'],
    ['Commit Session', 'commit'],
    ['Log Off', 'log off'],
    ['Manage Systems', 'manage systems'],
    ['Manage Organizations', 'manage organizations'],
    ['Organization Contacts', 'contacts'],
    ['Archived Systems', 'archived systems'],
    ['Operator Directory', 'operator directory'],
    ['Unarchive Evidence', 'unarchive'],
    ['Reconciliation', 'reconciliation'],
    ['Last Results', 'last results'],
    ['View Audit Log', 'audit log'],
    ['Compliance Snapshot (PDF)', 'compliance snapshot'],
    ['Open Local Workspace', 'open workspace'],
    ['Restore Backup', 'restore'],
    ['Color Scheme', 'color scheme']
  ]) {
    assert.equal(button(name).disabled, false, `${name} is available`);
    fireEvent.click(button(name));
    assert.equal(run.ran.at(-1), ran);
  }
  assert.ok(!document.querySelector('.read-only-banner'));
});

test('Read-Only Access offers only what reads, and a banner to switch to Full Access', () => {
  const run = open({ accessMode: 'read-only', canWrite: false });
  assert.ok(button('Map Existing System Folder'));
  for (const name of [
    'Sync',
    /^Clean Up/,
    'Commit Session',
    'Manage Systems',
    'Manage Organizations',
    'Unarchive Evidence',
    'Reconciliation',
    'Last Results',
    'Compliance Snapshot (PDF)',
    'Open Local Workspace',
    'Restore Backup'
  ])
    assert.ok(!hasButton(name), `${name} is not offered`);
  for (const name of [
    'Organization Contacts',
    'Archived Systems',
    'Operator Directory',
    'View Audit Log',
    'Color Scheme'
  ])
    assert.ok(hasButton(name), `${name} is still offered`);
  const banner = document.querySelector('.read-only-banner')!;
  assert.equal(banner.getAttribute('role'), 'status');
  // The banner and the Session menu both offer the switch.
  const switches = () =>
    screen.getAllByRole('button', { name: 'Switch to Full Access' }) as HTMLButtonElement[];
  assert.equal(switches().length, 2);
  for (const control of switches()) fireEvent.click(control);
  assert.deepEqual(run.ran, ['switch access', 'switch access']);
  cleanup();
  open({ accessMode: 'read-only', canWrite: false, switchAccessDisabled: true });
  assert.ok(switches().every(control => control.disabled));
  cleanup();
  open({ accessMode: 'read-only', canWrite: false, onSwitchAccess: undefined });
  assert.ok(!hasButton('Switch to Full Access'));
});

test('a new workstation with Full Access can add its first system before any folder is mapped', () => {
  open({
    systems: [],
    system: undefined,
    selectedSystemId: '',
    folderName: undefined,
    sessionState: 'unmapped'
  });
  assert.equal(button('Manage Systems').disabled, false);
  assert.equal(button('Log Off').disabled, false, 'an unmapped session can still log off');
  assert.ok(screen.getByText('Add a System to Begin'));
  const picker = screen.getByLabelText('Information System') as unknown as HTMLSelectElement;
  assert.equal(picker.disabled, true);
  assert.deepEqual(
    [...picker.options].map(option => option.text),
    ['No Systems Configured']
  );
  cleanup();
  open({
    accessMode: 'read-only',
    canWrite: false,
    systems: [],
    system: undefined,
    selectedSystemId: ''
  });
  assert.ok(screen.getByText('Map an Existing System to Begin'));
});

test('the system picker lists active systems and selects one', () => {
  const run = open();
  const picker = screen.getByLabelText('Information System') as unknown as HTMLSelectElement;
  assert.deepEqual(
    [...picker.options].map(option => option.text),
    ['Atlas']
  );
  assert.equal(picker.value, 'system-1');
  assert.ok(screen.getByText('GSS'));
  fireEvent.change(picker, { target: { value: 'system-1' } });
  assert.deepEqual(run.ran, ['select system-1']);
});

test('while Sync runs, it can be stopped and the other actions wait', () => {
  const run = open({ syncRunning: true });
  fireEvent.click(button('Stop Sync'));
  assert.deepEqual(run.ran, ['stop sync']);
  for (const name of ['Sync', 'Commit Session', 'Log Off', 'Manage Systems', 'View Audit Log'])
    assert.equal(button(name).disabled, true, `${name} waits`);
  assert.equal(
    (screen.getByLabelText('Information System') as unknown as HTMLSelectElement).disabled,
    true
  );
});

test('Log Off waits while the session is starting, idle, or blocked', () => {
  for (const sessionState of ['starting', 'idle', 'blocked', 'logged-off'] as const) {
    open({ sessionState });
    assert.equal(button('Log Off').disabled, true, sessionState);
    cleanup();
  }
});

test('actions that need the mapped folder or the portable launcher wait for them', () => {
  open({ folderName: undefined });
  for (const name of [
    'Commit Session',
    'Operator Directory',
    'View Audit Log',
    'Reconciliation',
    'Open Local Workspace'
  ]) {
    assert.equal(button(name).disabled, true, `${name} needs the mapped folder`);
    assert.equal(button(name).title, "Map the system's folder first.", `${name} says why`);
  }
  cleanup();
  open({ portableHost: false });
  assert.ok(!hasButton('Commit Session'));
  assert.ok(!hasButton('Open Local Workspace'));
  assert.ok(!hasButton('Last Results'));
  assert.ok(
    !hasButton('Operator Directory'),
    'only the Windows launcher has an operator directory'
  );
});

test('a disabled action says why, and an available one has no tooltip', () => {
  open({ pendingCleanupCount: 0 });
  assert.equal(
    button('Clean Up').title,
    'Nothing to clean up. Sync lists files that need attention here.'
  );
  cleanup();
  open({ pendingCleanupCount: 2 });
  assert.equal(button('Clean Up (2)').title, '');
  cleanup();
  open({ syncRunning: true });
  assert.equal(button('View Audit Log').title, 'Wait for Sync to finish.');
});

test('the local change indicator shows under the toolbar', () => {
  open({ sessionChanges: { state: 'pending' } });
  assert.ok(screen.getByText('Changes Pending Commit'));
});

test('the Session menu holds the folder, commit, access switch, theme and log off', () => {
  const run = open();
  const session = menu('Session');
  for (const [name, ran] of [
    ['Map System Folder', 'map'],
    ['Commit Session', 'commit'],
    ['Switch to Read-Only Access', 'switch access'],
    ['Dark Mode', 'theme'],
    ['Log Off', 'log off']
  ]) {
    assert.ok(session.contains(button(name)), `${name} is in the Session menu`);
    fireEvent.click(session.querySelector('summary')!);
    fireEvent.click(button(name));
    assert.deepEqual(openMenus(), [], `${name} closes the menu`);
    assert.equal(run.ran.at(-1), ran);
  }
  assert.equal(button('Dark Mode').getAttribute('aria-pressed'), 'false');
  assert.match(session.textContent!, /Version 9\.9\.9/);
  assert.match(session.textContent!, /Folder ATLAS/);
  cleanup();
  open({ dark: true, folderName: undefined });
  assert.equal(button('Light Mode').getAttribute('aria-pressed'), 'true');
  assert.match(menu('Session').textContent!, /No folder mapped/);
});

test('Sync is the one primary action, and Read-Only Access has no daily actions', () => {
  open();
  assert.deepEqual(
    [...document.querySelectorAll('button.primary')].map(item => item.textContent),
    ['Sync']
  );
  cleanup();
  open({ accessMode: 'read-only', canWrite: false });
  assert.equal(document.querySelector('.daily-actions')!.children.length, 0);
});

test('Recovery Center is in System Tools in the Windows app, and says why when it cannot open', () => {
  const run = open({ onRecoveryCenter: () => void run.ran.push('recovery') });
  assert.ok(menu('System Tools').contains(button('Recovery Center')));
  fireEvent.click(button('Recovery Center'));
  assert.equal(run.ran.at(-1), 'recovery');
  cleanup();
  open({ onRecoveryCenter: () => undefined, recoveryDisabledReason: 'Wait for Sync to finish.' });
  assert.equal(button('Recovery Center').disabled, true);
  assert.equal(button('Recovery Center').title, 'Wait for Sync to finish.');
  cleanup();
  open({ portableHost: false, onRecoveryCenter: () => undefined });
  assert.ok(!hasButton('Recovery Center'), 'a browser session has no launcher recovery state');
});
