'use client';

import { useEffect, useRef, useState } from 'react';
import type { SystemRecord } from '../domain/tracker-models.ts';
import type { AccessMode } from '../lib/session-utils.ts';
import { SessionChangeIndicator, type SessionChangeSummary } from './SessionChangeIndicator.tsx';
import { isOfflineSnapshotSystem } from '../application/offline-snapshot.ts';
import { editionLabel } from '../lib/app-edition.ts';

type Props = {
  dark: boolean;
  onToggleTheme: () => void;
  accessMode: AccessMode;
  sessionState: 'unmapped' | 'starting' | 'active' | 'idle' | 'logged-off' | 'blocked';
  syncRunning: boolean;
  canWrite: boolean;
  portableHost: boolean;
  systems: SystemRecord[];
  system?: SystemRecord;
  selectedSystemId: string;
  folderName?: string;
  version: string;
  syncText: string;
  pendingCleanupCount: number;
  storageStatus: string;
  sessionChanges: SessionChangeSummary;
  onMap: () => void;
  onSync: () => void;
  onStopSync: () => void;
  onCleanup: () => void;
  onCommit: () => void;
  onLogOff: () => void;
  onSelectSystem: (systemId: string) => void;
  onManageSystems: () => void;
  onManageOrganizations: () => void;
  onContacts: () => void;
  onArchivedSystems: () => void;
  onUnarchive: () => void;
  onOperatorDirectory: () => void;
  onReconciliation: () => void;
  onLastResults?: () => void;
  onAuditLog: () => void;
  onOpenWorkspace: () => void;
  onColorScheme: () => void;
  onRestore: () => void;
  /** Opens the Recovery Center (Windows app only); the reason it cannot open now, if any. */
  onRecoveryCenter?: () => void;
  recoveryDisabledReason?: string;
  onComplianceSnapshot: () => void;
  /** Opens Contact Users: emails to individual users, organizations, or all users. */
  onContactUsers?: () => void;
  onSwitchAccess?: () => void;
  switchAccessDisabled?: boolean;
};

export function OperatorDashboardHeader(props: Props) {
  const { onLastResults, onRecoveryCenter, onSwitchAccess } = props,
    mapped = Boolean(props.selectedSystemId && props.folderName),
    active = props.sessionState === 'active',
    // Why a control is unavailable, shown as its tooltip: the first reason that applies, or none when it can be used.
    why = (...checks: [boolean, string][]) => checks.find(([applies]) => applies)?.[1],
    syncBusy: [boolean, string] = [props.syncRunning, 'Wait for Sync to finish.'],
    needsSystem: [boolean, string] = [!props.system, 'Add an information system first.'],
    needsFolder: [boolean, string] = [!mapped, "Map the system's folder first."],
    needsSession: [boolean, string] = [!active, 'Available once the session is active.'],
    cleanupEmpty: [boolean, string] = [
      !props.pendingCleanupCount,
      'Nothing to clean up. Sync lists files that need attention here.'
    ],
    saving: [boolean, string] = [props.storageStatus === 'saving', 'Wait for the save to finish.'],
    snapshot = isOfflineSnapshotSystem(props.selectedSystemId);
  type Menu = 'users' | 'reports' | 'tools' | 'session';
  const [openMenu, setOpenMenu] = useState<Menu | null>(null),
    root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A pointer or focus anywhere outside the open menu closes it; another menu's button then opens its own.
    function outside(event: PointerEvent | FocusEvent) {
      const open = root.current?.querySelector('details.action-menu[open]');
      if (!open?.contains(event.target as Node)) setOpenMenu(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      // Closing hides the item that had focus; give focus back to the menu's button rather than the page.
      const menu = (document.activeElement as HTMLElement | null)?.closest('details.action-menu');
      if (menu && root.current?.contains(menu)) menu.querySelector<HTMLElement>('summary')?.focus();
      setOpenMenu(null);
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, []);
  const toggleMenu = (menu: Menu) => (event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault();
      setOpenMenu(current => (current === menu ? null : menu));
    },
    runMenuAction = (action: () => void) => {
      setOpenMenu(null);
      action();
    };
  return (
    <div ref={root} className="app-header">
      <header className="app-bar">
        <div className="app-brand">
          {/* eslint-disable-next-line @next/next/no-img-element -- The portable Vite build serves this small static launcher logo directly. */}
          <img
            className="brand-logo"
            src="/audit-icon.png"
            alt="A.U.D.I.T. logo: a verified document under a magnifying glass"
          />
          <div>
            <div className="brand-title">
              <h1>A.U.D.I.T.</h1>
              <span className="edition-badge">{editionLabel}</span>
            </div>
            <p className="subtitle">Automated User Data Integration and Tracking</p>
          </div>
        </div>
        <nav className="toolbar-menus" aria-label="Menus">
          <details className="action-menu" open={openMenu === 'users'}>
            <summary aria-expanded={openMenu === 'users'} onClick={toggleMenu('users')}>
              User Administration
            </summary>
            <div>
              {/* Full Access before any folder is mapped is exactly when a new workstation adds its first system. */}
              {props.accessMode === 'full' && (
                <button
                  disabled={!!why(syncBusy)}
                  title={why(syncBusy)}
                  onClick={() => runMenuAction(props.onManageSystems)}
                >
                  Manage Systems
                </button>
              )}
              {props.canWrite && (
                <button
                  disabled={!!why(syncBusy, needsFolder, needsSession)}
                  title={why(syncBusy, needsFolder, needsSession)}
                  onClick={() => runMenuAction(props.onManageOrganizations)}
                >
                  Manage Organizations
                </button>
              )}
              <button
                disabled={!!why(syncBusy, needsSystem)}
                title={why(syncBusy, needsSystem)}
                onClick={() => runMenuAction(props.onContacts)}
              >
                Organization Contacts
              </button>
              <button
                disabled={!!why(syncBusy)}
                title={why(syncBusy)}
                onClick={() => runMenuAction(props.onArchivedSystems)}
              >
                Archived Systems
              </button>
              {/* The operator directory lives in the Windows launcher, so a browser session has none to show. */}
              {props.portableHost && (
                <button
                  disabled={!!why(syncBusy, needsFolder)}
                  title={why(syncBusy, needsFolder)}
                  onClick={() => runMenuAction(props.onOperatorDirectory)}
                >
                  Operator Directory
                </button>
              )}
              {props.canWrite && (
                <button
                  disabled={!!why(syncBusy, needsFolder, needsSession)}
                  title={why(syncBusy, needsFolder, needsSession)}
                  onClick={() => runMenuAction(props.onUnarchive)}
                >
                  Unarchive Evidence
                </button>
              )}
            </div>
          </details>
          <details className="action-menu" open={openMenu === 'reports'}>
            <summary aria-expanded={openMenu === 'reports'} onClick={toggleMenu('reports')}>
              Reports &amp; Oversight
            </summary>
            <div>
              {props.canWrite && (
                <button
                  disabled={!!why(syncBusy, needsFolder)}
                  title={why(syncBusy, needsFolder)}
                  onClick={() => runMenuAction(props.onReconciliation)}
                >
                  Reconciliation
                </button>
              )}
              {props.canWrite && props.portableHost && onLastResults && (
                <button
                  disabled={!!why(syncBusy, needsFolder)}
                  title={why(syncBusy, needsFolder)}
                  onClick={() => runMenuAction(onLastResults)}
                >
                  Last Results
                </button>
              )}
              <button
                disabled={!!why(syncBusy, needsFolder)}
                title={why(syncBusy, needsFolder)}
                onClick={() => runMenuAction(props.onAuditLog)}
              >
                View Audit Log
              </button>
              {props.canWrite && (
                <button
                  disabled={!!why(syncBusy, needsSystem)}
                  title={why(syncBusy, needsSystem)}
                  onClick={() => runMenuAction(props.onComplianceSnapshot)}
                >
                  Compliance Snapshot (PDF)
                </button>
              )}
            </div>
          </details>
          {/* Color Scheme is for everyone; the other System Tools items need write access. */}
          <details className="action-menu" open={openMenu === 'tools'}>
            <summary aria-expanded={openMenu === 'tools'} onClick={toggleMenu('tools')}>
              System Tools
            </summary>
            <div>
              {props.canWrite && props.portableHost && (
                <button
                  disabled={!!why(syncBusy, needsFolder)}
                  title={why(syncBusy, needsFolder)}
                  onClick={() => runMenuAction(props.onOpenWorkspace)}
                >
                  Open Local Workspace
                </button>
              )}
              {props.canWrite && (
                <button
                  disabled={!!why(syncBusy, needsSystem)}
                  title={why(syncBusy, needsSystem)}
                  onClick={() => runMenuAction(props.onRestore)}
                >
                  Restore Backup
                </button>
              )}
              {props.portableHost && onRecoveryCenter && (
                <button
                  disabled={!!props.recoveryDisabledReason}
                  title={props.recoveryDisabledReason}
                  onClick={() => runMenuAction(onRecoveryCenter)}
                >
                  Recovery Center
                </button>
              )}
              <button onClick={() => runMenuAction(props.onColorScheme)}>Color Scheme</button>
            </div>
          </details>
        </nav>
        <div className="app-bar-end">
          <span className={`access-mode-badge ${props.accessMode}`}>
            {props.accessMode === 'read-only'
              ? 'Read-Only Access'
              : props.accessMode === 'full'
                ? 'Full Access'
                : 'Choose Access'}
          </span>
          <a href="/user-guide" className="guide-link" target="_blank" rel="noopener noreferrer">
            User Guide
          </a>
          <details className="action-menu session-menu" open={openMenu === 'session'}>
            <summary aria-expanded={openMenu === 'session'} onClick={toggleMenu('session')}>
              Session
            </summary>
            <div>
              {!snapshot && (
                <button
                  disabled={
                    props.syncRunning ||
                    props.accessMode === 'unselected' ||
                    props.sessionState === 'starting'
                  }
                  onClick={() => runMenuAction(props.onMap)}
                >
                  {props.accessMode === 'read-only'
                    ? 'Map Existing System Folder'
                    : 'Map System Folder'}
                </button>
              )}
              {props.canWrite && props.portableHost && (
                <button
                  disabled={!!why(syncBusy, needsFolder, saving)}
                  title={why(syncBusy, needsFolder, saving)}
                  onClick={() => runMenuAction(props.onCommit)}
                >
                  Commit Session
                </button>
              )}
              {onSwitchAccess && props.accessMode !== 'unselected' && !snapshot && (
                <button
                  disabled={props.switchAccessDisabled}
                  onClick={() => runMenuAction(onSwitchAccess)}
                >
                  {props.accessMode === 'full'
                    ? 'Switch to Read-Only Access'
                    : 'Switch to Full Access'}
                </button>
              )}
              <button
                type="button"
                aria-pressed={props.dark}
                onClick={() => runMenuAction(props.onToggleTheme)}
              >
                {props.dark ? 'Light Mode' : 'Dark Mode'}
              </button>
              <button
                disabled={props.syncRunning || !(active || props.sessionState === 'unmapped')}
                onClick={() => runMenuAction(props.onLogOff)}
              >
                Log Off
              </button>
              <small>
                Version {props.version}
                <br />
                {props.folderName ? (
                  <>
                    Folder <code>{props.folderName}</code>
                  </>
                ) : (
                  'No folder mapped'
                )}
              </small>
            </div>
          </details>
        </div>
      </header>
      {props.accessMode === 'read-only' && !snapshot && (
        <section className="read-only-banner" role="status">
          <div>
            <strong>Read-Only Access</strong>
            <span>
              You can review, search, filter, report, and export. To change records or files, switch
              to Full Access. Only one person can have Full Access to a system at a time.
            </span>
          </div>
          {props.onSwitchAccess && (
            <button
              type="button"
              className="secondary"
              disabled={props.switchAccessDisabled}
              onClick={props.onSwitchAccess}
            >
              Switch to Full Access
            </button>
          )}
        </section>
      )}
      <section className="toolbar">
        <div className="system-select">
          <label>Information System</label>
          <select
            aria-label="Information System"
            value={props.selectedSystemId}
            disabled={props.syncRunning || !props.systems.some(system => !system.archived)}
            onChange={event => props.onSelectSystem(event.target.value)}
          >
            {!props.systems.some(system => !system.archived) && (
              <option value="">No Systems Configured</option>
            )}
            {props.systems
              .filter(system => !system.archived)
              .map(system => (
                <option key={system.id} value={system.id}>
                  {system.name}
                </option>
              ))}
          </select>
          <span>
            {props.system?.type ??
              (props.accessMode === 'full'
                ? 'Add a System to Begin'
                : 'Map an Existing System to Begin')}
          </span>
        </div>
        <div className="daily-actions">
          {props.canWrite && (
            <button
              className="primary"
              disabled={!!why(syncBusy, needsSystem)}
              title={why(syncBusy, needsSystem)}
              onClick={props.onSync}
            >
              {props.syncText}
            </button>
          )}
          {props.canWrite && props.syncRunning && (
            <button className="secondary" onClick={props.onStopSync}>
              Stop Sync
            </button>
          )}
          {props.canWrite && (
            <button
              className="secondary"
              disabled={!!why(syncBusy, cleanupEmpty)}
              title={why(syncBusy, cleanupEmpty)}
              onClick={props.onCleanup}
            >
              Clean Up{props.pendingCleanupCount ? ` (${props.pendingCleanupCount})` : ''}
            </button>
          )}
          {props.canWrite && props.onContactUsers && (
            <button
              type="button"
              className="secondary contact-users-button"
              disabled={!!why(syncBusy, needsFolder)}
              title={why(syncBusy, needsFolder)}
              onClick={() => {
                setOpenMenu(null);
                props.onContactUsers?.();
              }}
            >
              Contact Users
            </button>
          )}
        </div>
      </section>
      {!snapshot && <SessionChangeIndicator summary={props.sessionChanges} />}
    </div>
  );
}
