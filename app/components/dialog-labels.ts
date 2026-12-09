/** The dialogs the main screen opens, one at a time. */
export type PageModal =
  | 'systems'
  | 'organizations'
  | 'contacts'
  | 'share'
  | 'organization-status'
  | 'archived'
  | 'add'
  | 'report'
  | 'messages'
  | 'user'
  | 'evidence'
  | 'renamer'
  | 'unarchive'
  | 'reconciliation'
  | 'sync-scope'
  | 'sync-review'
  | 'last-results'
  | 'restore'
  | 'audit'
  | 'operators'
  | 'colors';

const dialogLabels: Partial<Record<PageModal, string>> = {
  systems: 'Manage Information Systems',
  organizations: 'Manage Organizations',
  contacts: 'Organization Contacts',
  share: 'Share with Organizations',
  'organization-status': 'Organization Status File',
  archived: 'Archived Systems',
  add: 'Add User',
  messages: 'Prepare Compliance Email',
  report: 'Compliance Snapshot',
  user: 'User Record',
  renamer: 'Document Renamer',
  unarchive: 'Unarchive Evidence',
  reconciliation: 'Reconciliation',
  'sync-review': 'Review Sync Results',
  'last-results': 'Last Results',
  restore: 'Restore Backup',
  audit: 'Audit Log',
  operators: 'Operator Directory',
  colors: 'Color Scheme'
};

/** The accessible name of the open dialog; a dialog without its own name is the generic A.U.D.I.T. Dialog. */
export function dialogLabelFor(modal: PageModal | null) {
  return (modal && dialogLabels[modal]) || 'A.U.D.I.T. Dialog';
}
