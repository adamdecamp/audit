import type { UserRecord } from '../domain/tracker-models.ts';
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
  organizations,
  hasPendingResults,
  onClose,
  onStart
}: {
  effectiveSelected: string;
  users: UserRecord[];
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
