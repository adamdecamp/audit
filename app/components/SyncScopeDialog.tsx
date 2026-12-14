import type { UserRecord } from '../domain/tracker-models.ts';
import type { OrganizationNoticePolicy } from '../domain/organization-notice-policy.ts';
import type { SyncMode } from '../lib/sync-mode-utils.ts';
import { outlookRequest } from '../services/page-helpers.ts';
import { AccessibleModal } from './AccessibleModal.tsx';
import { OutlookIntakePanel } from './OutlookIntakePanel.tsx';
import { SyncScopeModal } from './TrackerViewParts.tsx';

/**
 * The window where the operator chooses what Sync scans, with the Outlook check for the selected system. Choosing a
 * scope closes the window and starts Sync.
 */
export function SyncScopeDialog({
  effectiveSelected,
  users,
  noticePolicies,
  organizations,
  hasPendingResults,
  onClose,
  onStart
}: {
  effectiveSelected: string;
  users: UserRecord[];
  /** Organizations whose users are not emailed directly; their group emails may send their documents. */
  noticePolicies?: readonly OrganizationNoticePolicy[];
  organizations: string[];
  hasPendingResults: boolean;
  onClose: () => void;
  onStart: (forceFull: boolean, organization: undefined | string, syncMode: SyncMode) => void;
}) {
  return (
    <AccessibleModal label="Choose Sync Scope" onClose={onClose}>
      <SyncScopeModal
        organizations={organizations}
        hasPendingResults={hasPendingResults}
        outlook={
          <OutlookIntakePanel
            systemId={effectiveSelected}
            users={users}
            noticePolicies={noticePolicies}
            request={outlookRequest(effectiveSelected)}
          />
        }
        onStart={(forceFull, organization, syncMode) => {
          onClose();
          onStart(forceFull, organization, syncMode);
        }}
      />
    </AccessibleModal>
  );
}
