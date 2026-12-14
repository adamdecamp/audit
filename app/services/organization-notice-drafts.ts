import {
  newOrganizationNoticeId,
  prepareOrganizationNotice,
  type OrganizationNoticeEntry
} from '../application/organization-notice.ts';
import { recordOrganizationNoticeHistory } from '../application/workflow-utils.ts';
import { noticePolicyFor } from '../domain/organization-notice-policy.ts';
import { storeComplianceReport } from './evidence-storage.ts';
import { organizationServices } from './report-presets.ts';
import { appendAudit, currentActor, isPortableRoot, rootFor } from './storage-session.ts';
import type { NotificationDraftContext } from './notification-drafts.ts';

/** Preparing Organization Notices from the page's current state, for createNotificationDrafts. */
export function createOrganizationNoticeDraft(context: NotificationDraftContext) {
  const { activeUser, setActiveUser, setUsers, systems, users, writeSystemManifest } = context;
  /**
   * One Organization Notice for an organization whose users are not emailed directly: a PDF in Reports, a history
   * entry on each listed user, and an Outlook draft to the organization's group email.
   */
  return async function prepareOrganizationNoticeDraft(
    systemId: string,
    organization: string,
    entries: OrganizationNoticeEntry[]
  ) {
    const system = systems.find(item => item.id === systemId),
      policy = noticePolicyFor(system?.organizationNoticePolicies ?? [], organization),
      root = rootFor(systemId);
    if (!system || !policy || !root)
      throw new Error(
        `Map the information system and record a group email for ${organization} first.`
      );
    let nextUsers = users;
    const result = await prepareOrganizationNotice(
      {
        system,
        organization: policy.organization,
        groupEmails: policy.groupEmails,
        entries,
        operator: currentActor(),
        generatedAt: new Date(),
        noticeId: newOrganizationNoticeId()
      },
      {
        portable: isPortableRoot(root),
        storeReport: (filename, bytes) => storeComplianceReport(root, filename, bytes),
        audit: action => appendAudit(action, systemId),
        recordHistory: async (userIds, describe) => {
          nextUsers = recordOrganizationNoticeHistory(
            users,
            userIds,
            describe,
            new Date().toISOString(),
            currentActor()
          );
          await writeSystemManifest(root, systemId, systems, nextUsers);
          setUsers(nextUsers);
          if (activeUser && userIds.includes(activeUser.id))
            setActiveUser(nextUsers.find(user => user.id === activeUser.id) ?? activeUser);
        },
        draft: request => organizationServices.draft(systemId, request)
      }
    );
    return { message: result.message, users: nextUsers };
  };
}
