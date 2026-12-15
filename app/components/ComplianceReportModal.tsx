'use client';

import { useState } from 'react';
import type { ProcessingStatus } from './ProcessingPanel.tsx';
import { notify } from './NotificationCenter.tsx';
import type {
  ComplianceReportInput,
  ReportRequirement,
  ReportUser
} from '../application/compliance-report.ts';
import { detailedErrorMessage } from '../lib/error-utils.ts';
import {
  complianceTimeZoneFor,
  instantOnCalendarDay,
  latestReportingDate
} from '../lib/compliance-time-zone.ts';
import {
  daysOverdueFor,
  exceptionFor,
  requiredKinds,
  statusFor
} from '../application/user-status-utils.ts';
import { applicationVersion, complianceRuleSetVersion } from '../lib/version.ts';
import type { SystemRecord, UserRecord } from '../domain/tracker-models.ts';
import { OrganizationEmailOptions } from './OrganizationEmailOptions.tsx';
import {
  organizationEmailPlan,
  organizationReportBody,
  organizationReportSubject,
  whileOutlookDraftBusy
} from '../application/organization-report-email.ts';
import { launcherPost } from '../infrastructure/launcher-session-client.ts';
import {
  acquireLease,
  appendAudit,
  currentActor,
  leaseHolderMessage,
  reportOperationalError,
  rootFor,
  trackerWindow
} from '../services/storage-session.ts';
import { releaseLease } from '../services/system-storage.ts';
import { storeComplianceReport } from '../services/evidence-storage.ts';
import { type ReportPreset, organizationServices } from '../services/report-presets.ts';
import { sharedLabelsFor } from '../domain/user-requirements.ts';

export function ComplianceReportModal({
  systems,
  users,
  preset,
  persistSystem,
  onProcessing
}: {
  systems: SystemRecord[];
  users: UserRecord[];
  preset?: ReportPreset;
  persistSystem: (systemId: string) => Promise<void>;
  onProcessing: (status: ProcessingStatus) => void;
}) {
  const today = latestReportingDate(
      systems.filter(system => !system.archived).map(system => system.id)
    ),
    defaults = systems.filter(system => !system.archived).map(system => system.id),
    [systemIds, setSystemIds] = useState<string[]>(
      preset?.systemIds ?? (defaults.length ? defaults : systems.map(system => system.id))
    ),
    [organizations, setOrganizations] = useState<string[]>(
      preset?.organizations ??
        Array.from(
          new Set(users.filter(user => !user.disabled).map(user => user.organization))
        ).sort()
    ),
    [reportingDate, setReportingDate] = useState(today),
    [generating, setGenerating] = useState(false),
    [result, setResult] = useState<{ filename: string; sha256: string; drafts?: number } | null>(
      null
    ),
    [emailing, setEmailing] = useState(preset?.emailing ?? false),
    [positions, setPositions] = useState(['ISSM', 'ISSO']),
    availableOrganizations = Array.from(
      new Set(
        users
          .filter(user => !user.disabled && systemIds.includes(user.systemId))
          .map(user => user.organization)
      )
    ).sort(),
    selectedOrganizations = organizations.filter(value => availableOrganizations.includes(value)),
    usersInScope = users.filter(
      user =>
        !user.disabled &&
        systemIds.includes(user.systemId) &&
        selectedOrganizations.includes(user.organization)
    ),
    contacts = systems
      .filter(system => systemIds.includes(system.id))
      .flatMap(system => system.organizationContacts ?? []),
    noticePolicies = systems
      .filter(system => systemIds.includes(system.id))
      .flatMap(system => system.organizationNoticePolicies ?? []),
    plan = organizationEmailPlan(selectedOrganizations, contacts, positions, noticePolicies),
    emailable = plan.filter(item => item.recipients.length),
    portable = Boolean(trackerWindow().__portableHost);
  function toggle(value: string, current: string[], setter: (value: string[]) => void) {
    setter(current.includes(value) ? current.filter(item => item !== value) : [...current, value]);
  }
  async function generate() {
    if (
      !systemIds.length ||
      !selectedOrganizations.length ||
      !usersInScope.length ||
      (emailing && !emailable.length)
    )
      return;
    setGenerating(true);
    setResult(null);
    onProcessing({
      title: 'Compliance Snapshot',
      phase: 'Preparing Report Scope',
      processed: 0,
      total: 9,
      unit: 'steps',
      state: 'running'
    });
    let opened = 0;
    try {
      const missingMappings = systemIds.filter(systemId => !rootFor(systemId));
      if (missingMappings.length)
        throw new Error(
          `Map the shared folder for: ${missingMappings.map(id => systems.find(system => system.id === id)?.name ?? id).join(', ')}.`
        );
      const { createComplianceSnapshotPdf } = await import('../application/compliance-report.ts'),
        systemsById = new Map(systems.map(system => [system.id, system])),
        asOfFor = (systemId: string) =>
          instantOnCalendarDay(reportingDate, complianceTimeZoneFor(systemId)),
        selectedSystems = systemIds.map(id => systemsById.get(id)?.name ?? id),
        sessionId = trackerWindow().__trackerSessionId,
        active = trackerWindow().__activeSystemId,
        draftSystem = active && systemIds.includes(active) ? active : systemIds[0],
        persisted = new Set<string>();
      if (!sessionId) throw new Error('The current tracker session is unavailable.');
      // Emailing gives each organization its own report, stored and audited like any other, attached to a draft for its contacts.
      const scopes = emailing
        ? emailable.map(item => ({
            organizations: [item.organization],
            recipients: item.recipients
          }))
        : [{ organizations: selectedOrganizations, recipients: [] as string[] }];
      let reportHash = '',
        filename = '';
      for (const scope of scopes) {
        const scopeUsers = usersInScope.filter(user =>
            scope.organizations.includes(user.organization)
          ),
          generatedAtUtc = new Date().toISOString(),
          reportId = `RPT-${generatedAtUtc.replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          label = emailing ? `${scope.organizations[0]}: ` : '',
          reportUsers: ReportUser[] = scopeUsers.map(user => ({
            id: user.id,
            systemId: user.systemId,
            systemName: systemsById.get(user.systemId)?.name ?? 'Unknown system',
            organization: user.organization,
            affiliatedOrganizations: user.affiliatedOrganizations,
            disabled: false,
            roles: user.roles,
            privilegedTypes: user.privilegedTypes
          })),
          requirements: ReportRequirement[] = scopeUsers.flatMap(user => {
            const asOf = asOfFor(user.systemId);
            return requiredKinds(user).map(artifact => {
              const exception = exceptionFor(user, artifact, asOf);
              return {
                userId: user.id,
                systemId: user.systemId,
                systemName: systemsById.get(user.systemId)?.name ?? 'Unknown system',
                organization: user.organization,
                affiliatedOrganizations: user.affiliatedOrganizations,
                roles: user.roles,
                privilegedTypes: user.privilegedTypes,
                artifact,
                status: statusFor(user, artifact, asOf),
                daysOverdue: daysOverdueFor(user, artifact, asOf),
                exceptionThrough: exception?.expiresOn,
                exceptionApprover: exception?.approvedBy
              };
            });
          }),
          input: ComplianceReportInput = {
            reportId,
            generatedAtUtc,
            operator: currentActor(),
            applicationVersion,
            ruleSetVersion: complianceRuleSetVersion,
            reportingDate,
            recordStatus: 'Active',
            selectedSystems,
            selectedOrganizations: scope.organizations,
            users: reportUsers,
            requirements,
            ...sharedLabelsFor(
              reportUsers.map(user => user.systemId),
              requirements.map(row => row.artifact)
            )
          },
          bytes = await createComplianceSnapshotPdf(input, (phase, processed, total) => {
            onProcessing({
              title: 'Compliance Snapshot',
              phase: label + phase,
              processed,
              total,
              unit: 'steps',
              state: 'running'
            });
            void launcherPost('/api/activity', true);
          });
        filename = `Compliance-Snapshot_${reportId}_${reportingDate.replaceAll('-', '')}.pdf`;
        for (const [systemIndex, systemId] of systemIds.entries()) {
          const systemName = systems.find(system => system.id === systemId)?.name ?? systemId;
          onProcessing({
            title: 'Compliance Snapshot',
            phase: `${label}Storing and Auditing Report Copies`,
            processed: systemIndex,
            total: systemIds.length,
            unit: 'systems',
            state: 'running',
            detail: `Storing report for ${systemName}.`
          });
          await launcherPost('/api/activity', true);
          const root = rootFor(systemId)!;
          let temporaryLease = false;
          if (trackerWindow().__activeSystemId !== systemId) {
            const lease = await acquireLease(root, sessionId);
            if (!lease.acquired) throw new Error(`${systemName}: ${leaseHolderMessage(lease)}`);
            temporaryLease = true;
          }
          try {
            if (!persisted.has(systemId)) {
              await persistSystem(systemId);
              persisted.add(systemId);
            }
            const stored = await storeComplianceReport(root, filename, bytes);
            reportHash = stored.sha256;
            if (
              !(await appendAudit(
                `GENERATE COMPLIANCE SNAPSHOT: report ${reportId}; file ${stored.filename}; SHA-256 ${stored.sha256}; reporting date ${reportingDate}; systems ${selectedSystems.join(', ')}; organizations ${scope.organizations.join(', ')}; record status Active`,
                systemId
              ))
            )
              throw new Error('The report was stored, but its audit entry could not be written.');
            if (emailing && systemId === draftSystem) {
              // Each emailing scope holds exactly one organization (built above).
              const organization = scope.organizations[0];
              if (organization === undefined)
                throw new Error('An organization email scope has no organization.');
              if (
                !(await appendAudit(
                  `PREPARE ORGANIZATION COMPLIANCE EMAIL: organization ${organization}; report ${reportId}; recipients ${scope.recipients.join(', ')}; attachment ${stored.filename}`,
                  systemId
                ))
              )
                throw new Error(
                  `The audit record for the ${organization} email could not be written, so its draft was not opened.`
                );
              onProcessing({
                title: 'Compliance Snapshot',
                phase: `${label}Opening Outlook Draft`,
                processed: opened,
                total: scopes.length,
                unit: 'drafts',
                state: 'running'
              });
              if (
                (await whileOutlookDraftBusy(() =>
                  organizationServices.draft(systemId, {
                    to: scope.recipients.join('; '),
                    subject: organizationReportSubject(selectedSystems, organization),
                    body: organizationReportBody({
                      organization,
                      systemNames: selectedSystems,
                      reportingDate,
                      userCount: scopeUsers.length,
                      reportId,
                      sha256: stored.sha256
                    }),
                    reportFilename: stored.filename,
                    reportSha256: stored.sha256,
                    auditSystemIds: systemIds
                  })
                )) === null
              )
                throw new Error(
                  'Emailing each organization requires the A.U.D.I.T. portable application.'
                );
              opened++;
            }
          } finally {
            if (temporaryLease) await releaseLease(root, sessionId);
          }
          onProcessing({
            title: 'Compliance Snapshot',
            phase: `${label}Storing and Auditing Report Copies`,
            processed: systemIndex + 1,
            total: systemIds.length,
            unit: 'systems',
            state: 'running',
            detail: `Stored report for ${systemName}.`
          });
        }
        if (!emailing) {
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          const link = document.createElement('a'),
            url = URL.createObjectURL(new Blob([copy], { type: 'application/pdf' }));
          link.href = url;
          link.download = filename;
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 0);
        }
      }
      setResult({ filename, sha256: reportHash, ...(emailing ? { drafts: opened } : {}) });
      onProcessing({
        title: 'Compliance Snapshot',
        phase: 'Report Complete',
        processed: systemIds.length,
        total: systemIds.length,
        unit: 'systems',
        state: 'complete',
        detail: emailing ? `${opened} Outlook drafts opened for review.` : filename
      });
    } catch (error) {
      const raw =
          error instanceof Error
            ? error.message
            : 'The Compliance Snapshot could not be generated.',
        message =
          (opened
            ? `${opened} organization draft${opened === 1 ? ' was' : 's were'} opened before this stopped. `
            : '') +
          (/failed to fetch/i.test(raw)
            ? 'The local Windows launcher stopped responding while the Compliance Snapshot was being stored. No unverified report was recorded. Reopen the tracker and try again.'
            : raw);
      const mapped = systemIds.filter(systemId => !!rootFor(systemId)),
        reports = await Promise.all(
          mapped.map(systemId =>
            reportOperationalError(
              'Compliance Snapshot generation failed.',
              new Error(message),
              systemId
            )
          )
        );
      const detailed =
        reports[0]?.message ??
        detailedErrorMessage('Compliance Snapshot generation failed.', message, 'unavailable');
      onProcessing({
        title: 'Compliance Snapshot',
        phase: 'Report Failed',
        processed: 0,
        unit: 'systems',
        state: 'error',
        detail: detailed
      });
      notify(detailed, 'error', 'Compliance Snapshot Failed');
    } finally {
      setGenerating(false);
    }
  }
  return (
    <>
      <p className="eyebrow">Audit Reporting</p>
      <h2>Compliance Snapshot</h2>
      <p className="hint">
        Select the evidence scope. Disabled users are excluded. The PDF is downloaded and a
        checksum-protected copy is stored in each selected system&apos;s Reports folder.
      </p>
      <div className="form-grid">
        <label>
          Reporting Date
          <input
            type="date"
            max={today}
            value={reportingDate}
            onChange={event => setReportingDate(event.target.value)}
          />
        </label>
      </div>
      <h3>Information Systems</h3>
      <div className="check-grid">
        {systems.map(system => (
          <label key={system.id}>
            <input
              type="checkbox"
              checked={systemIds.includes(system.id)}
              onChange={() => toggle(system.id, systemIds, setSystemIds)}
            />
            {system.name}
            {system.archived ? ' (Archived)' : ''}
          </label>
        ))}
      </div>
      <h3>Organizations</h3>
      <div className="directory-actions">
        <button
          type="button"
          disabled={
            !availableOrganizations.length ||
            selectedOrganizations.length === availableOrganizations.length
          }
          onClick={() => setOrganizations(availableOrganizations)}
        >
          Select All
        </button>
        <button
          type="button"
          disabled={!selectedOrganizations.length}
          onClick={() => setOrganizations([])}
        >
          Clear
        </button>
      </div>
      <div className="check-grid" role="group" aria-label="Organizations to Report">
        {availableOrganizations.map(organization => (
          <label key={organization}>
            <input
              type="checkbox"
              checked={selectedOrganizations.includes(organization)}
              onChange={() => toggle(organization, organizations, setOrganizations)}
            />
            {organization}
          </label>
        ))}
      </div>
      <OrganizationEmailOptions
        enabled={emailing}
        available={portable}
        onEnabled={setEmailing}
        contacts={contacts}
        positions={positions}
        onPositions={setPositions}
        plan={plan}
      />
      <div className="message-summary">
        <strong>
          {usersInScope.length} Active User{usersInScope.length === 1 ? '' : 's'} in Scope
        </strong>
        <span>
          {systemIds.length} System{systemIds.length === 1 ? '' : 's'} ·{' '}
          {selectedOrganizations.length} Organization{selectedOrganizations.length === 1 ? '' : 's'}
        </span>
      </div>
      <button
        className="primary full"
        disabled={
          generating ||
          !systemIds.length ||
          !selectedOrganizations.length ||
          !usersInScope.length ||
          !reportingDate ||
          (emailing && !emailable.length)
        }
        onClick={() => void generate()}
      >
        {generating
          ? 'Generating and Storing…'
          : emailing
            ? `Generate and Open ${emailable.length} Outlook Draft${emailable.length === 1 ? '' : 's'}`
            : 'Generate Compliance Snapshot'}
      </button>
      {result &&
        (result.drafts === undefined ? (
          <p className="hint">
            <b>Generated:</b> {result.filename}
            <br />
            <b>SHA-256:</b> <code>{result.sha256}</code>
          </p>
        ) : (
          <p className="hint">
            <b>
              {result.drafts} Outlook draft{result.drafts === 1 ? '' : 's'} opened.
            </b>{' '}
            Review each draft before sending. Every organization&apos;s report is stored in the
            Reports folder.
          </p>
        ))}
    </>
  );
}
