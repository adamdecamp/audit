'use client';

import { useEffect, useRef, useState } from 'react';
import { existingOrganizationName } from '../lib/organization-name.ts';
import { EvidenceFilePicker } from './EvidenceFilePicker.tsx';
import { RoleCheckboxes } from './RoleCheckboxes.tsx';
import { notify } from './NotificationCenter.tsx';
import { InputError } from '../lib/input-error.ts';
import {
  derivedAffiliatedOrganizations,
  parseAffiliatedOrganizations,
  withSaarDesignationAffiliation
} from '../lib/affiliated-organization-utils.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';
import { changeDescription } from '../domain/change-description.ts';
import { acceptsEvidenceExtension, evidenceFileLimit } from '../application/evidence-validation.ts';
import {
  disabledSaarFilename,
  manualEvidenceTarget,
  parseDate,
  saarStoredLabelChange,
  validateNewUserSaarFilename,
  type ManualEvidenceSource
} from '../lib/filename-utils.ts';
import { manualSaarPrefill } from '../lib/manual-saar-utils.ts';
import { needsElevatedRole, requiredKinds } from '../application/user-status-utils.ts';
import { kindLabelFor } from '../domain/user-requirements.ts';
import {
  parsePrivilegedUsernames,
  privilegedTypesFromUsernames,
  validPrivilegedUsername
} from '../lib/privileged-type-utils.ts';
import { readSaarFile } from '../application/saar-reader.ts';
import { addUserBlockers, manualAddEvidenceGate } from '../lib/user-update-utils.ts';
import { saarAccountMetadata } from '../application/workflow-utils.ts';
import type { Artifact, SystemRecord, UserRecord } from '../domain/tracker-models.ts';
import {
  mergeExtractionProvenance,
  operatorProvenance,
  saarExtractionProvenance
} from '../application/extraction-provenance.ts';
import {
  appendAudit,
  currentActor,
  reportOperationalError,
  rootFor
} from '../services/storage-session.ts';
import { warnAuditFailure } from '../services/system-storage.ts';
import {
  storeEvidenceArtifact,
  validateManualEvidenceSelection
} from '../services/evidence-storage.ts';
import { showOperationalError, uid, validEmail } from '../services/page-helpers.ts';

export function AddUser({
  system,
  organizations = [],
  existingEmails = [],
  onAdd
}: {
  system: SystemRecord;
  organizations?: string[];
  existingEmails?: readonly string[];
  onAdd: (u: UserRecord) => void;
}) {
  const [u, setU] = useState<UserRecord>({
      id: uid(),
      systemId: system.id,
      organization: '',
      affiliatedOrganizations: [],
      last: '',
      first: '',
      middle: '',
      email: '',
      disabled: false,
      roles: ['General'],
      privilegedUsernames: [],
      privilegedTypes: [],
      artifacts: []
    }),
    [affiliatedOrganizationText, setAffiliatedOrganizationText] = useState(''),
    [privilegedAccountText, setPrivilegedAccountText] = useState(''),
    [uploads, setUploads] = useState<Record<string, File>>({}),
    [uploadSources, setUploadSources] = useState<Record<string, ManualEvidenceSource>>({}),
    [saving, setSaving] = useState(false),
    [saarPrefill, setSaarPrefill] = useState<{
      state: 'reading' | 'ready' | 'error';
      message: string;
      /** The chosen SAAR could not be read, so adding the user would be refused until it is replaced. */
      unreadable?: boolean;
    } | null>(null),
    [missingEvidenceOverride, setMissingEvidenceOverride] = useState(false),
    [overrideJustification, setOverrideJustification] = useState(''),
    saarReadSequence = useRef(0),
    // The form as it stands now. Reading a SAAR takes a moment, and the operator may keep typing meanwhile.
    latestUser = useRef(u),
    set = (k: keyof UserRecord, v: unknown) =>
      setU(current => {
        const field = ['last', 'first', 'middle'].includes(k)
          ? 'identity'
          : k === 'organization'
            ? 'organization'
            : k === 'email'
              ? 'officialEmail'
              : undefined;
        return {
          ...current,
          [k]: v,
          ...(field
            ? {
                extractionProvenance: operatorProvenance(current.extractionProvenance, {
                  [field]: `${String(k)} entered or edited by the operator.`
                })
              }
            : {})
        };
      }),
    required = requiredKinds(u),
    needsPrivilegedAccount = u.roles.includes('Privileged'),
    evidenceGate = manualAddEvidenceGate({
      requiredKinds: required,
      selectedKinds: Object.keys(uploads),
      overrideSelected: missingEvidenceOverride,
      overrideComment: overrideJustification
    }),
    missingSupportingKinds = evidenceGate.missingKinds.filter(kind => kind !== 'SAAR'),
    // Worked out on every render from the user as it stands, the same way Add User stores it, so editing the name,
    // organization, Access Roles or privileged usernames after choosing a file never leaves a stale stored name.
    storedUser = { ...u, organization: existingOrganizationName(u.organization, organizations) },
    uploadTargets: Record<string, string | undefined> = Object.fromEntries(
      Object.entries(uploadSources).map(([kind, source]) => [
        kind,
        manualEvidenceTarget(storedUser, kind, source)
      ])
    ),
    unnameableKinds = required.filter(
      kind => uploads[kind] && uploadSources[kind] && !uploadTargets[kind]
    ),
    saarLabelChange = uploadSources.SAAR
      ? saarStoredLabelChange(uploadSources.SAAR.filename, uploadTargets.SAAR)
      : undefined,
    complete =
      !!u.last &&
      !!u.first &&
      !!u.organization &&
      validEmail(u.email) &&
      (!needsPrivilegedAccount ||
        (u.privilegedUsernames.length > 0 &&
          u.privilegedUsernames.every(validPrivilegedUsername))) &&
      evidenceGate.allowed &&
      unnameableKinds.length === 0 &&
      !saarPrefill?.unreadable;
  useEffect(() => {
    latestUser.current = u;
  }, [u]);
  function setRoles(roles: string[]) {
    if (!needsElevatedRole(roles)) setPrivilegedAccountText('');
    setU(current => ({
      ...(needsElevatedRole(roles)
        ? { ...current, roles }
        : { ...current, roles, privilegedUsernames: [], privilegedTypes: [] }),
      extractionProvenance: operatorProvenance(current.extractionProvenance, {
        accountType: 'Access Role selected by the operator.'
      })
    }));
  }
  function setPrivilegedAccounts(value: string) {
    setPrivilegedAccountText(value);
    const privilegedUsernames = parsePrivilegedUsernames(value);
    setU(current => ({
      ...current,
      privilegedUsernames,
      privilegedTypes: privilegedTypesFromUsernames(privilegedUsernames),
      extractionProvenance: operatorProvenance(current.extractionProvenance, {
        accountType: 'Privileged account types derived from operator-entered usernames.'
      })
    }));
  }
  async function selectUpload(kind: string, file: File) {
    try {
      if (kind !== 'SAAR') {
        const { pdfName } = await validateManualEvidenceSelection(u, kind, file);
        setUploads(current => ({ ...current, [kind]: file }));
        setUploadSources(current => ({ ...current, [kind]: { filename: file.name, pdfName } }));
        return;
      }
      if (disabledSaarFilename(file.name)) {
        setSaarPrefill({
          state: 'error',
          message:
            'This SAAR filename is marked DISABLED. It cannot create an active user record; place it in the mapped system folder and run Sync so the Archive preflight can retain it.'
        });
        return;
      }
      const sequence = ++saarReadSequence.current;
      setSaarPrefill({
        state: 'reading',
        message: 'Reading the SAAR filename and fillable PDF fields…'
      });
      const read = await readSaarFile(file);
      if (sequence !== saarReadSequence.current) return;
      // Fill in from the SAAR on top of the form as it stands when the read finishes, so what the operator typed
      // while it was read is kept wherever the SAAR has no value of its own.
      const prefill = manualSaarPrefill(file.name, read, read.pdfName),
        filenameValidation = validateNewUserSaarFilename(file.name, {
          identity:
            prefill.last && prefill.first
              ? { last: prefill.last, first: prefill.first }
              : undefined,
          organization: prefill.organization || undefined
        }),
        detected = filenameValidation.valid
          ? saarAccountMetadata(filenameValidation.role, filenameValidation.privilegedTypes)
          : undefined,
        withSaar = (current: UserRecord): UserRecord => {
          const organization = prefill.organization || current.organization,
            email = prefill.email || current.email;
          return {
            ...current,
            last: prefill.last || current.last,
            first: prefill.first || current.first,
            middle: prefill.middle || current.middle,
            organization,
            email,
            affiliatedOrganizations: read.designation
              ? withSaarDesignationAffiliation(current.affiliatedOrganizations, read.designation)
              : derivedAffiliatedOrganizations({ ...current, organization, email }),
            ...(detected
              ? { roles: detected.roles, privilegedTypes: detected.privilegedTypes }
              : {})
          };
        },
        populated = [
          prefill.last && 'name',
          prefill.organization && 'organization',
          prefill.email && 'Official Email',
          read.designation && `${read.designation} designation`
        ].filter(Boolean),
        namedBy = (user: UserRecord) =>
          JSON.stringify([user.last, user.first, user.middle, user.organization, user.roles]);
      const conflictNote = prefill.identityConflict
        ? `The filename names ${prefill.identityConflict.filename}, but the SAAR form names ${prefill.identityConflict.form}. The filename's name was used: check it before adding the user. `
        : '';
      let nextUser = withSaar(latestUser.current),
        pdfName: string | undefined;
      try {
        ({ pdfName } = await validateManualEvidenceSelection(nextUser, kind, file));
      } catch (error) {
        if (!(error instanceof InputError) || sequence !== saarReadSequence.current) throw error;
        // Keep what the SAAR told us, so the operator only has to fix the file, not retype the user.
        setU(current => withSaar(current));
        const undated = !parseDate(file.name) && !(read.pdfName && parseDate(read.pdfName));
        setSaarPrefill({
          state: 'error',
          message: `${populated.length ? `Prepopulated ${populated.join(', ')} from the SAAR. ` : ''}${conflictNote}${
            undated
              ? `The SAAR was not attached: its filename has no date. Rename it Last_First_(ORG)_GEN_SAAR_DDMMMYYYY.pdf, using the date the SAAR was signed (for example ${nextUser.last || 'Last'}_${nextUser.first || 'First'}_(${nextUser.organization || 'ORG'})_GEN_SAAR_05DEC2026.pdf), then choose it again.`
              : `The SAAR was not attached. ${error.message}`
          }`
        });
        return;
      }
      // The check above also takes a moment; apply the SAAR to anything typed during it too.
      const latest = withSaar(latestUser.current);
      if (namedBy(latest) !== namedBy(nextUser))
        ({ pdfName } = await validateManualEvidenceSelection(latest, kind, file));
      nextUser = latest;
      setU({
        ...nextUser,
        extractionProvenance: mergeExtractionProvenance(
          nextUser.extractionProvenance,
          saarExtractionProvenance(read, file.name, nextUser.organization)
        )
      });
      setUploads(current => ({ ...current, [kind]: file }));
      setUploadSources(current => ({ ...current, [kind]: { filename: file.name, pdfName } }));
      if (read.error && !read.manualEntryAllowed) {
        setSaarPrefill({
          state: 'error',
          message: `${conflictNote}${populated.length ? `Prepopulated ${populated.join(', ')} where available. ` : ''}${read.error}`,
          unreadable: true
        });
        return;
      }
      if (read.manualEntryAllowed) {
        setSaarPrefill({
          state: 'ready',
          message: `${conflictNote}${populated.length ? `Prepopulated ${populated.join(', ')}. ` : ''}Enter Official Email manually because the SAAR field is blank or invalid.`
        });
        return;
      }
      setSaarPrefill({
        state: 'ready',
        message: populated.length
          ? `${conflictNote}Prepopulated ${populated.join(', ')} from the filename and verified SAAR fields.`
          : 'The SAAR was read, but no identity, organization, Official Email, or Designation of Person values were available.'
      });
    } catch (error) {
      // A file the operator can fix is not an operational failure: it is shown, not written to the error report.
      if (error instanceof InputError) {
        if (kind === 'SAAR') setSaarPrefill({ state: 'error', message: error.message });
        notify(error.message, 'warning', 'Check the Selected File');
        return;
      }
      const reported = await reportOperationalError(
        `${kind} upload validation failed while adding a user.`,
        error,
        system.id,
        { fallback: 'Document Renamer could not validate this upload.' }
      );
      if (kind === 'SAAR') setSaarPrefill({ state: 'error', message: reported.detail });
      notify(reported.message, 'error', `${kind} Upload Validation Failed`);
    }
  }
  async function submit() {
    const root = rootFor(system.id);
    if (!root) {
      notify(
        `Map the shared folder for ${system.name} before adding a user. Details: evidence cannot be stored without its mapped system folder. Audit: no mapped system audit log is available.`,
        'warning',
        'Mapped Folder Required'
      );
      return;
    }
    setSaving(true);
    try {
      const decision = manualAddEvidenceGate({
          requiredKinds: required,
          selectedKinds: Object.keys(uploads),
          overrideSelected: missingEvidenceOverride,
          overrideComment: overrideJustification
        }),
        saar = uploads.SAAR;
      if (!decision.allowed)
        throw new InputError(
          decision.missingKinds.includes('SAAR')
            ? 'A completed SAAR is required to create a user record and cannot be overridden.'
            : 'Select every required supporting artifact or authorize the missing evidence with an override and justification.'
        );
      if (!saar)
        throw new InputError(
          'A completed SAAR is required to create a user record and cannot be overridden.'
        );
      if (disabledSaarFilename(saar.name))
        throw new InputError(
          'A SAAR marked DISABLED is archive-only and cannot be attached to a new user profile.'
        );
      if (existingEmails.some(value => value.trim().toLowerCase() === u.email.trim().toLowerCase()))
        throw new InputError(
          'That Official Email is already assigned to another user record. Open that user to update it instead of adding a second record.'
        );
      const uploadedFiles = required.flatMap(kind => {
        const file = uploads[kind];
        return file ? [{ kind, file }] : [];
      });
      let total = 0;
      for (const { kind, file } of uploadedFiles) {
        if (!acceptsEvidenceExtension(file.name))
          throw new InputError(`${kind}: select a PDF or a ZIP containing one PDF.`);
        if (file.size > evidenceFileLimit)
          throw new InputError(`${file.name} exceeds the 100 MB file limit.`);
        total += file.size;
      }
      if (total > 250 * 1024 * 1024)
        throw new InputError('The uploaded documents exceed the 250 MB per-user limit.');
      const saarEmail = await readSaarFile(saar);
      if (saarEmail.error && !saarEmail.manualEntryAllowed)
        throw new InputError(`SAAR: ${saarEmail.error}`);
      if (saarEmail.email && saarEmail.email.toLowerCase() !== u.email.trim().toLowerCase())
        throw new InputError('Official Email must match the value in the uploaded SAAR.');
      const emailSource = saarEmail.email
          ? 'verified from the uploaded SAAR'
          : 'entered manually because the uploaded SAAR Official Email field was blank or invalid',
        artifacts: Artifact[] = [],
        user: UserRecord = {
          ...u,
          organization: existingOrganizationName(u.organization, organizations)
        };
      for (const { kind, file } of uploadedFiles)
        artifacts.push(await storeEvidenceArtifact(root, user, kind, file, 'Manual Add'));
      const cleanJustification = oneLine(decision.justification),
        overrideDetail = decision.overrideApplied
          ? `; missing evidence override for ${decision.missingKinds.join(', ')}; justification: ${cleanJustification}`
          : '',
        record: UserRecord = {
          ...user,
          email: u.email.trim(),
          artifacts,
          changes: [
            {
              timestamp: new Date().toISOString(),
              actor: currentActor(),
              action: decision.overrideApplied
                ? 'Add user with missing evidence override'
                : 'Add user',
              description: changeDescription(
                `Initial access record created; Official Email ${emailSource}${overrideDetail}`
              ),
              rolesBefore: [],
              rolesAfter: [...u.roles],
              files: artifacts.map(a => a.filename)
            }
          ]
        };
      warnAuditFailure(
        await appendAudit(
          `ADD USER${decision.overrideApplied ? ' WITH MISSING EVIDENCE OVERRIDE' : ''}: ${u.last}, ${u.first}; roles ${u.roles.join(', ')}; privileged usernames ${u.privilegedUsernames.join(', ') || 'none'}; Official Email ${emailSource}; stored ${artifacts.length} validated PDF evidence files${overrideDetail}; ${system.name}`,
          system.id
        )
      );
      onAdd(record);
    } catch (error) {
      if (error instanceof InputError) {
        notify(error.message, 'warning', 'Check the New User');
        return;
      }
      await showOperationalError(
        `Add user failed for ${u.last || 'unknown'}, ${u.first || 'unknown'}.`,
        error,
        system.id,
        { fallback: 'Unable to validate and store the uploaded PDF evidence.' }
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <p className="eyebrow">New Access Record</p>
      <h2>Add User</h2>
      <p className="hint">
        Start by dropping the SAAR below or choosing it with File Explorer. The app uses its
        filename first, then supported fillable SAAR fields, to prepopulate the user details.
      </p>
      <div className="form-grid">
        <label>
          Last Name
          <input maxLength={100} value={u.last} onChange={e => set('last', e.target.value)} />
        </label>
        <label>
          First Name
          <input maxLength={100} value={u.first} onChange={e => set('first', e.target.value)} />
        </label>
        <label>
          Middle Initial
          <input maxLength={1} value={u.middle} onChange={e => set('middle', e.target.value)} />
        </label>
        <label>
          Storage Organization
          <input
            maxLength={200}
            list="add-user-organizations"
            value={u.organization}
            onChange={e => set('organization', e.target.value)}
          />
          <datalist id="add-user-organizations">
            {organizations.map(value => (
              <option key={value} value={value} />
            ))}
          </datalist>
          <small>Controls evidence folder placement and filename routing.</small>
        </label>
        <label className="span2">
          Affiliated Organization(s)
          <input
            maxLength={4000}
            value={affiliatedOrganizationText}
            onChange={e => {
              setAffiliatedOrganizationText(e.target.value);
              set('affiliatedOrganizations', parseAffiliatedOrganizations(e.target.value));
            }}
            placeholder="Agency, division, contractor, subcontractor"
          />
          <small>
            Optional. Separate multiple values with commas or semicolons. These values are
            searchable and do not move evidence files.
          </small>
        </label>
        <label className="span2">
          Official Email
          <input
            maxLength={254}
            type="email"
            value={u.email}
            onChange={e => set('email', e.target.value)}
          />
          <small>
            When present, Official Email is read from the uploaded fillable SAAR. Manual entry
            remains available when that SAAR field is blank or invalid.
          </small>
        </label>
        <RoleCheckboxes roles={u.roles} systemId={system.id} onChange={setRoles} />
        <label>
          Privileged Username(s)
          <input
            maxLength={2000}
            disabled={!needsPrivilegedAccount}
            placeholder="username_admin, username_dta"
            value={privilegedAccountText}
            onChange={e => setPrivilegedAccounts(e.target.value)}
          />
          <small>
            Use username_type. Separate multiple accounts with commas. DTA is a Privileged User
            Type.
          </small>
        </label>
        <label>
          Derived PRIV User Type(s)
          <input
            readOnly
            value={u.privilegedTypes.join(', ')}
            placeholder="Derived from the Username Suffix"
          />
        </label>
      </div>
      <h3>Required Evidence Documents</h3>
      <div className="artifact-list upload-list">
        {required.map(kind => (
          <EvidenceFilePicker
            key={kind}
            kind={kind}
            label={kindLabelFor(kind, system.id)}
            file={uploads[kind]}
            canonicalName={uploadTargets[kind]}
            nameUnavailable={unnameableKinds.includes(kind)}
            nameWarning={kind === 'SAAR' ? saarLabelChange : undefined}
            unreadable={kind === 'SAAR' && !!saarPrefill?.unreadable}
            onFile={file => selectUpload(kind, file)}
          />
        ))}
      </div>
      {missingSupportingKinds.length > 0 && (
        <div className="change-box">
          <label className="span2">
            <span>
              <input
                type="checkbox"
                checked={missingEvidenceOverride}
                onChange={e => {
                  setMissingEvidenceOverride(e.target.checked);
                  if (!e.target.checked) setOverrideJustification('');
                }}
              />{' '}
              Override Missing Supporting Evidence
            </span>
            <small>
              Create the user now and leave these requirements marked Missing:{' '}
              {missingSupportingKinds.join(', ')}. A SAAR is always required and cannot be
              overridden.
            </small>
          </label>
          {missingEvidenceOverride && (
            <label className="span2">
              Override Justification
              <textarea
                required
                maxLength={500}
                value={overrideJustification}
                onChange={e => setOverrideJustification(e.target.value)}
                placeholder="Explain why the user must be added before the missing evidence is available."
              />
            </label>
          )}
        </div>
      )}
      {saarPrefill && <p className={`saar-prefill ${saarPrefill.state}`}>{saarPrefill.message}</p>}
      <p className="hint">
        Destination: {system.name} mapped folder / Organizations / storage organization / user. ZIP
        filenames preserve the evidence name so Missing and Overdue checks continue to work.
      </p>
      {/* The blockers and Add User stay in view at the bottom of the dialog while the form scrolls. */}
      <div className="dialog-footer">
        {!saving && (!complete || saarPrefill?.state === 'reading') && (
          <p className="add-user-blockers" role="status">
            Still needed to add this user:{' '}
            {addUserBlockers({
              last: u.last,
              first: u.first,
              organization: u.organization,
              emailValid: validEmail(u.email),
              privilegedNeeded: needsPrivilegedAccount,
              privilegedValid:
                u.privilegedUsernames.length > 0 &&
                u.privilegedUsernames.every(validPrivilegedUsername),
              missingKinds: evidenceGate.missingKinds,
              overrideSelected: missingEvidenceOverride,
              overrideComment: overrideJustification,
              saarReading: saarPrefill?.state === 'reading',
              saarUnreadable: !!saarPrefill?.unreadable,
              unnameableKinds
            }).join('; ')}
            .
          </p>
        )}
        <button
          className="primary full"
          disabled={!complete || saving || saarPrefill?.state === 'reading'}
          onClick={() => void submit()}
        >
          {saving ? 'Validating and Storing…' : 'Add User'}
        </button>
      </div>
    </>
  );
}
