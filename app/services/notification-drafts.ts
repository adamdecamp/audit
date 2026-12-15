import {
  type NotificationIssue,
  type NotificationState,
  type NotificationTemplate,
  individualNotificationBody,
  notificationTemplateFor,
  notificationWordingFor,
  outlookDraftSubject
} from '../application/notification-utils.ts';
import {
  isComplianceNotificationChange,
  recordBatchIssueNotificationHistory,
  recordComplianceNotificationHistory,
  recordIndividualComplianceNotificationHistory
} from '../application/workflow-utils.ts';
import { individualEmailCc } from '../domain/organization-contacts.ts';
import { noticePolicyFor } from '../domain/organization-notice-policy.ts';
import type { UserRecord } from '../domain/tracker-models.ts';
import { requirementPolicyFor } from '../domain/user-requirements.ts';
import { decodeOperationReceipt } from '../infrastructure/portable-contracts.ts';
import { decodeJsonResponse } from '../infrastructure/runtime-decoders.ts';
import { validEmail } from './page-helpers.ts';
import {
  appendAudit,
  currentActor,
  isPortableRoot,
  portableRequest,
  rootFor
} from './storage-session.ts';
import type { PageContext } from './page-context.ts';
import { createOrganizationNoticeDraft } from './organization-notice-drafts.ts';
import type { Dispatch, SetStateAction } from 'react';

/** What recording Outlook notification drafts uses from the page. */
export type NotificationDraftContext = Pick<
  PageContext,
  'setUsers' | 'systems' | 'users' | 'writeSystemManifest'
> & {
  activeUser: UserRecord | null;
  setActiveUser: Dispatch<SetStateAction<UserRecord | null>>;
};

/**
 * Recording batch and individual Outlook notification drafts in each user's compliance notification history. The
 * page calls this on every render, so each function sees that render's state, as it did when these were declared
 * inside the page component.
 */
export function createNotificationDrafts(context: NotificationDraftContext) {
  const { activeUser, setActiveUser, setUsers, systems, users, writeSystemManifest } = context;
  async function recordNotificationDraft(
    userIds: string[],
    state: NotificationState,
    artifact: string,
    batchNumber: number,
    batchTotal: number,
    /** For a batch about all overdue and missing documents: each user's own requirements, for their history. */
    issuesById?: ReadonlyMap<string, readonly NotificationIssue[]>
  ) {
    const selectedIds = new Set(userIds),
      timestamp = new Date().toISOString(),
      nextUsers = issuesById
        ? recordBatchIssueNotificationHistory(
            users,
            new Map([...issuesById].filter(([id]) => selectedIds.has(id))),
            timestamp,
            currentActor(),
            batchNumber,
            batchTotal
          )
        : recordComplianceNotificationHistory(
            users,
            selectedIds,
            state,
            artifact,
            timestamp,
            currentActor(),
            batchNumber,
            batchTotal
          ),
      systemIds = Array.from(
        new Set(nextUsers.filter(user => selectedIds.has(user.id)).map(user => user.systemId))
      );
    for (const systemId of systemIds) {
      const root = rootFor(systemId);
      if (!root)
        throw new Error(
          `The mapped folder for ${systems.find(system => system.id === systemId)?.name ?? systemId} is unavailable.`
        );
      await writeSystemManifest(root, systemId, systems, nextUsers);
    }
    setUsers(nextUsers);
    if (activeUser && selectedIds.has(activeUser.id))
      setActiveUser(nextUsers.find(user => user.id === activeUser.id) ?? activeUser);
  }
  const prepareOrganizationNoticeDraft = createOrganizationNoticeDraft(context);
  async function prepareIndividualNotificationDraft(
    user: UserRecord,
    issues: NotificationIssue[],
    ccContactIds: string[] = []
  ) {
    const root = rootFor(user.systemId),
      system = systems.find(item => item.id === user.systemId),
      systemName = system?.name ?? 'Information System',
      cc = individualEmailCc(
        system?.organizationContacts ?? [],
        user.organization,
        ccContactIds,
        user.email
      );
    if (noticePolicyFor(system?.organizationNoticePolicies ?? [], user.organization)) {
      const notice = await prepareOrganizationNoticeDraft(user.systemId, user.organization, [
        { user, issues }
      ]);
      return {
        user: notice.users.find(item => item.id === user.id) ?? user,
        message: notice.message
      };
    }
    if (!root)
      throw new Error(
        `Map the shared folder for ${systemName} before preparing this draft so its audit and User Record history can be saved.`
      );
    if (!validEmail(user.email.trim()))
      throw new Error(
        'Add a valid Official Email to this User Record before preparing an Outlook draft.'
      );
    if (!issues.length)
      throw new Error(
        'This user has no missing, due-soon, or overdue requirements to include in a draft.'
      );
    const templateTypes = Array.from(
        new Set(
          issues
            .map(issue => notificationTemplateFor(issue.state, issue.requirement))
            .filter((value): value is Exclude<NotificationTemplate, null> => value !== null)
        )
      ),
      priorDraftCount = (user.changes ?? []).filter(isComplianceNotificationChange).length,
      attemptNumber = priorDraftCount + 1,
      body = individualNotificationBody(
        issues,
        attemptNumber,
        notificationWordingFor([requirementPolicyFor(user.systemId)])
      ),
      subject = outlookDraftSubject(
        'Action Required',
        systemName,
        'Account Documents',
        `Contact Attempt ${attemptNumber}`
      ),
      mailto = `mailto:${encodeURIComponent(user.email.trim())}?subject=${encodeURIComponent(subject)}${cc.emails.length ? `&cc=${encodeURIComponent(cc.emails.join(','))}` : ''}&body=${encodeURIComponent(body)}`,
      templateSummary = templateTypes.length ? templateTypes.join(', ') : 'none';
    if (templateTypes.length && !isPortableRoot(root))
      throw new Error(
        'The portable Windows launcher is required to attach the applicable Template-folder documents. Open the packaged Windows application and try again.'
      );
    const action = `PREPARE INDIVIDUAL OUTLOOK DRAFT: ${user.last}, ${user.first}; ${user.email}; contact attempt ${attemptNumber}; requirements ${issues.map(issue => `${issue.requirement} (${issue.state})`).join(', ')}; managed templates ${templateSummary}${cc.labels.length ? `; CC ${cc.labels.join(', ')}` : ''}`;
    if (!(await appendAudit(action, user.systemId)))
      throw new Error(
        'The tamper-evident audit record could not be written, so the Outlook draft was not prepared.'
      );
    const timestamp = new Date().toISOString(),
      nextUsers = recordIndividualComplianceNotificationHistory(
        users,
        user.id,
        issues,
        timestamp,
        currentActor()
      );
    await writeSystemManifest(root, user.systemId, systems, nextUsers);
    setUsers(nextUsers);
    if (activeUser?.id === user.id)
      setActiveUser(nextUsers.find(item => item.id === user.id) ?? user);
    const updatedUser = nextUsers.find(item => item.id === user.id) ?? user;
    if (isPortableRoot(root)) {
      const response = await portableRequest(root, 'outlook-draft', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: user.email.trim(),
            ...(cc.emails.length ? { cc: cc.emails.join(';') } : {}),
            subject,
            body,
            templateTypes,
            auditSystemIds: [user.systemId]
          })
        }),
        result = await decodeJsonResponse(response, 'Outlook draft', decodeOperationReceipt);
      return {
        user: updatedUser,
        message: `Outlook draft queued${templateTypes.length ? ` with ${templateTypes.length} applicable template${templateTypes.length === 1 ? '' : 's'} attached` : ''}${result.operationId ? ` · Operation ${result.operationId}` : ''}. It may take a moment for Outlook to display it.`
      };
    }
    window.location.assign(mailto);
    return {
      user: updatedUser,
      message:
        'Opening the default email application. Attachments and rich filename highlighting require the portable Windows launcher.'
    };
  }
  return {
    recordNotificationDraft,
    prepareIndividualNotificationDraft,
    prepareOrganizationNoticeDraft
  };
}
