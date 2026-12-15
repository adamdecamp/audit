import {
  RuntimeDecodeError,
  booleanValue,
  numberValue,
  objectValue,
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalText,
  stringArrayValue,
  stringValue,
  textValue,
  type RuntimeDecoder
} from './runtime-decoders.ts';

const sha256 = (value: string) => /^[a-f0-9]{64}$/i.test(value);

export type LeaseHolder = { actor: string; computer: string; startedAtUtc: string };
export type LeaseAcquireResponse = { acquired: boolean; holder?: LeaseHolder };
export const decodeLeaseAcquireResponse: RuntimeDecoder<LeaseAcquireResponse> = value => {
  const context = 'Lease acquisition',
    record = objectValue(value, context),
    acquired = booleanValue(record.acquired, context, '$.acquired');
  let holder: LeaseHolder | undefined;
  if (record.holder !== undefined && record.holder !== null) {
    const value = objectValue(record.holder, context, '$.holder'),
      startedAtUtc = stringValue(value.startedAtUtc, context, '$.holder.startedAtUtc', 50);
    if (Number.isNaN(Date.parse(startedAtUtc)))
      throw new Error(`${context} returned an invalid lease start timestamp.`);
    holder = {
      actor: stringValue(value.actor, context, '$.holder.actor', 500),
      computer: stringValue(value.computer, context, '$.holder.computer', 255),
      startedAtUtc
    };
  }
  if (acquired && holder) throw new Error(`${context} returned a holder for an acquired lease.`);
  return { acquired, holder };
};
export type LeaseRenewResponse = { renewed: boolean };
export const decodeLeaseRenewResponse: RuntimeDecoder<LeaseRenewResponse> = value => {
  const context = 'Lease renewal',
    record = objectValue(value, context);
  return { renewed: booleanValue(record.renewed, context, '$.renewed') };
};

export type OperatorDirectoryEntry = {
  fullName: string;
  windowsUser: string;
  firstSeenUtc: string;
  lastSeenUtc: string;
  auditEntries: number;
};
export type OperatorDirectoryResponse = {
  operators: OperatorDirectoryEntry[];
  generatedAtUtc: string;
  auditEntries: number;
};
export const decodeOperatorDirectoryResponse: RuntimeDecoder<OperatorDirectoryResponse> = value => {
  const context = 'Operator directory',
    record = objectValue(value, context),
    input = record.operators,
    generatedAtUtc = stringValue(record.generatedAtUtc, context, '$.generatedAtUtc', 50);
  if (!Array.isArray(input) || input.length > 10000)
    throw new RuntimeDecodeError(
      context,
      '$.operators',
      'an array with no more than 10000 entries'
    );
  if (Number.isNaN(Date.parse(generatedAtUtc)))
    throw new Error(`${context} returned an invalid generation timestamp.`);
  const operators = input.map((item, index) => {
    const entry = objectValue(item, context, `$.operators[${index}]`),
      firstSeenUtc = stringValue(
        entry.firstSeenUtc,
        context,
        `$.operators[${index}].firstSeenUtc`,
        50
      ),
      lastSeenUtc = stringValue(
        entry.lastSeenUtc,
        context,
        `$.operators[${index}].lastSeenUtc`,
        50
      );
    if (Number.isNaN(Date.parse(firstSeenUtc)) || Number.isNaN(Date.parse(lastSeenUtc)))
      throw new Error(`${context} returned an invalid operator timestamp.`);
    return {
      fullName: stringValue(entry.fullName, context, `$.operators[${index}].fullName`, 100),
      windowsUser: stringValue(
        entry.windowsUser,
        context,
        `$.operators[${index}].windowsUser`,
        500
      ),
      firstSeenUtc,
      lastSeenUtc,
      auditEntries: numberValue(
        entry.auditEntries,
        context,
        `$.operators[${index}].auditEntries`,
        1,
        100000000
      )
    };
  });
  return {
    operators,
    generatedAtUtc,
    auditEntries: numberValue(record.auditEntries, context, '$.auditEntries', 0, 100000000)
  };
};

/** `dirty` and `metadataCurrent` say whether the protected local database has saves not yet published; `databaseChangePending` also compares state hashes. */
export type WorkspaceStatusResponse = {
  noChanges: boolean;
  stateHash: string;
  databaseChangePending: boolean;
  pendingEvidenceCount: number;
  interruptedRecovery: boolean;
  evidenceWorkPending: boolean;
  saved: string;
  backup: string;
  dirty?: boolean;
  metadataCurrent?: boolean;
};
export const decodeWorkspaceStatusResponse: RuntimeDecoder<WorkspaceStatusResponse> = value => {
  const context = 'Workspace status',
    record = objectValue(value, context),
    stateHash = stringValue(record.stateHash, context, '$.stateHash', 64),
    noChanges = booleanValue(record.noChanges, context, '$.noChanges'),
    databaseChangePending = booleanValue(
      record.databaseChangePending,
      context,
      '$.databaseChangePending'
    ),
    pendingEvidenceCount = numberValue(
      record.pendingEvidenceCount,
      context,
      '$.pendingEvidenceCount',
      0,
      100000
    ),
    interruptedRecovery = booleanValue(
      record.interruptedRecovery,
      context,
      '$.interruptedRecovery'
    ),
    evidenceWorkPending = booleanValue(
      record.evidenceWorkPending,
      context,
      '$.evidenceWorkPending'
    );
  if (!sha256(stateHash)) throw new Error(`${context} returned an invalid state hash.`);
  if ((pendingEvidenceCount > 0 || interruptedRecovery) && !evidenceWorkPending)
    throw new Error(`${context} returned contradictory evidence work state.`);
  if (
    noChanges &&
    (databaseChangePending ||
      evidenceWorkPending ||
      pendingEvidenceCount > 0 ||
      interruptedRecovery)
  )
    throw new Error(`${context} returned a contradictory no changes result.`);
  if (!noChanges && !databaseChangePending && !evidenceWorkPending)
    throw new Error(`${context} returned no reason for a pending change.`);
  return {
    noChanges,
    stateHash,
    databaseChangePending,
    pendingEvidenceCount,
    interruptedRecovery,
    evidenceWorkPending,
    saved: stringValue(record.saved, context, '$.saved', 50),
    backup: stringValue(record.backup, context, '$.backup', 50),
    ...(record.dirty === undefined
      ? {}
      : { dirty: booleanValue(record.dirty, context, '$.dirty') }),
    ...(record.metadataCurrent === undefined
      ? {}
      : { metadataCurrent: booleanValue(record.metadataCurrent, context, '$.metadataCurrent') })
  };
};

export type WorkspacePublicationProgress = {
  active: boolean;
  phase: string;
  processed: number;
  total: number;
  filename: string;
  updatedAtUtc?: string;
};
export const decodeWorkspacePublicationProgress: RuntimeDecoder<
  WorkspacePublicationProgress
> = value => {
  const context = 'Workspace publication progress',
    record = objectValue(value, context),
    active = booleanValue(record.active, context, '$.active'),
    phase = stringValue(record.phase, context, '$.phase', 100),
    processed = numberValue(record.processed, context, '$.processed', 0, 1000000),
    total = numberValue(record.total, context, '$.total', 0, 1000000),
    filename = stringValue(record.filename, context, '$.filename', 500),
    updatedAtUtc = optionalString(record, 'updatedAtUtc', context, 50);
  if (processed > total) throw new Error(`${context} returned progress beyond its total.`);
  if (updatedAtUtc && Number.isNaN(Date.parse(updatedAtUtc)))
    throw new Error(`${context} returned an invalid UTC timestamp.`);
  return { active, phase, processed, total, filename, updatedAtUtc };
};

export type StoredEvidenceResponse = {
  filename: string;
  path: string;
  sha256: string;
  pdfSha256?: string;
  stored?: boolean;
};
export const decodeEvidenceFilenameResponse: RuntimeDecoder<{ filename: string }> = value => {
  const context = 'Evidence storage',
    record = objectValue(value, context);
  return { filename: stringValue(record.filename, context, '$.filename', 500) };
};
export const decodeStoredEvidenceResponse: RuntimeDecoder<StoredEvidenceResponse> = value => {
  const context = 'Evidence storage',
    record = objectValue(value, context),
    filename = stringValue(record.filename, context, '$.filename', 500),
    path = stringValue(record.path, context, '$.path'),
    hash = stringValue(record.sha256, context, '$.sha256', 64),
    pdfHash = optionalString(record, 'pdfSha256', context, 64);
  if (!sha256(hash) || (pdfHash && !sha256(pdfHash)))
    throw new Error(`${context} returned an invalid SHA-256 receipt.`);
  return {
    filename,
    path,
    sha256: hash,
    pdfSha256: pdfHash,
    stored: optionalBoolean(record, 'stored', context)
  };
};

export type EvidenceStatusResponse = StoredEvidenceResponse & { stored: boolean };
export const decodeEvidenceStatusResponse: RuntimeDecoder<EvidenceStatusResponse> = value => {
  const decoded = decodeStoredEvidenceResponse(value);
  if (decoded.stored === undefined) throw new Error('Evidence status returned no stored flag.');
  return { ...decoded, stored: decoded.stored };
};

/** A folder chosen in the picker: inspected only. `selection` is the one-time token that `select-confirm` maps it with. */
export type SelectedFolderResponse = {
  cancelled?: boolean;
  folderName?: string;
  selection?: string;
  manifest?: unknown;
};
export const decodeSelectedFolderResponse: RuntimeDecoder<SelectedFolderResponse> = value => {
  const context = 'Folder selection',
    record = objectValue(value, context);
  return {
    cancelled: optionalBoolean(record, 'cancelled', context),
    folderName: optionalString(record, 'folderName', context, 500),
    ...(record.selection !== undefined
      ? { selection: optionalString(record, 'selection', context, 64) }
      : {}),
    manifest: record.manifest
  };
};

export type CachedMappingContract = {
  storageId: string;
  systemId: string;
  folderName: string;
  manifest: unknown;
  source?: 'local-cache' | 'shared' | 'shared-cache';
  cachedAtUtc?: string;
  stateHash?: string;
};
export type CachedMappingResponse = { lastSystemId?: string; mappings?: CachedMappingContract[] };
export const decodeCachedMappingResponse: RuntimeDecoder<CachedMappingResponse> = value => {
  const context = 'Saved mappings',
    record = objectValue(value, context),
    input = record.mappings;
  if (input !== undefined && (!Array.isArray(input) || input.length > 1000))
    throw new Error(`${context} returned an invalid mappings list.`);
  const mappings = input?.map((item, index) => {
    const mapping = objectValue(item, context, `$.mappings[${index}]`),
      source = optionalString(mapping, 'source', context, 20);
    if (source !== undefined && !['local-cache', 'shared', 'shared-cache'].includes(source))
      throw new RuntimeDecodeError(
        context,
        `$.mappings[${index}].source`,
        'a recognized mapping source'
      );
    const stateHash = optionalString(mapping, 'stateHash', context, 64);
    if (stateHash !== undefined && !sha256(stateHash))
      throw new Error(`${context} returned an invalid state hash.`);
    return {
      storageId: stringValue(mapping.storageId, context, `$.mappings[${index}].storageId`, 100),
      systemId: stringValue(mapping.systemId, context, `$.mappings[${index}].systemId`, 100),
      folderName: stringValue(mapping.folderName, context, `$.mappings[${index}].folderName`, 500),
      manifest: mapping.manifest,
      source: source as CachedMappingContract['source'],
      cachedAtUtc: optionalString(mapping, 'cachedAtUtc', context, 50),
      stateHash
    };
  });
  return { lastSystemId: optionalString(record, 'lastSystemId', context, 100), mappings };
};

export type LastLogonRecord = {
  available: boolean;
  actor: string;
  timestampUtc: string;
  accessMode: string;
  actionCount: number;
  syncActions: number;
  userChanges: number;
  evidenceActions: number;
  reportActions: number;
  administrativeActions: number;
  /** When this system last finished a Sync (any operator), from the audit log. */
  lastSyncUtc?: string;
};
export const decodeLastLogonRecord: RuntimeDecoder<LastLogonRecord> = value => {
  const context = 'Last logon',
    record = objectValue(value, context),
    available = booleanValue(record.available, context, '$.available'),
    actor = stringValue(record.actor, context, '$.actor', 500),
    timestampUtc = stringValue(record.timestampUtc, context, '$.timestampUtc', 50),
    accessMode = stringValue(record.accessMode, context, '$.accessMode', 30);
  if (available && (!actor || !timestampUtc || Number.isNaN(Date.parse(timestampUtc))))
    throw new Error(`${context} returned an incomplete prior session.`);
  if (accessMode && !['Read-Only', 'Full Access'].includes(accessMode))
    throw new RuntimeDecodeError(context, '$.accessMode', 'a recognized access mode');
  return {
    available,
    actor,
    timestampUtc,
    accessMode,
    actionCount: numberValue(record.actionCount, context, '$.actionCount', 0, 10000000),
    syncActions: numberValue(record.syncActions, context, '$.syncActions', 0, 10000000),
    userChanges: numberValue(record.userChanges, context, '$.userChanges', 0, 10000000),
    evidenceActions: numberValue(record.evidenceActions, context, '$.evidenceActions', 0, 10000000),
    reportActions: numberValue(record.reportActions, context, '$.reportActions', 0, 10000000),
    administrativeActions: numberValue(
      record.administrativeActions,
      context,
      '$.administrativeActions',
      0,
      10000000
    ),
    ...lastSync(record, context)
  };
};
/** The last finished Sync, kept only when it is a real time (older launchers do not send it). */
function lastSync(record: Record<string, unknown>, context: string) {
  const value = optionalString(record, 'lastSyncUtc', context, 50);
  return value && !Number.isNaN(Date.parse(value)) ? { lastSyncUtc: value } : {};
}

export type StorageVerificationResponse = {
  saved: string;
  backup: string;
  filename: string;
  auditEntries: number;
  auditHeadHash: string;
  manifestSha256: string;
  lastLogon?: LastLogonRecord;
  checksumInitialized?: boolean;
  manifest?: unknown;
  localWorkspace?: boolean;
  workspacePath?: string;
  workspaceResumed?: boolean;
  workspaceRebased?: boolean;
  backupRecoveryWarning?: string;
  skippedBackupCount?: number;
  backupRebuilt?: boolean;
};
export const decodeStorageVerificationResponse: RuntimeDecoder<
  StorageVerificationResponse
> = value => {
  const context = 'Storage verification',
    record = objectValue(value, context),
    manifestSha256 = stringValue(record.manifestSha256, context, '$.manifestSha256', 64),
    auditHeadHash = stringValue(record.auditHeadHash, context, '$.auditHeadHash', 64);
  if (!sha256(manifestSha256) || !sha256(auditHeadHash))
    throw new Error(`${context} returned an invalid cryptographic hash.`);
  return {
    saved: stringValue(record.saved, context, '$.saved', 50),
    backup: stringValue(record.backup, context, '$.backup', 50),
    filename: stringValue(record.filename, context, '$.filename', 500),
    auditEntries: numberValue(record.auditEntries, context, '$.auditEntries'),
    auditHeadHash,
    manifestSha256,
    lastLogon: record.lastLogon === undefined ? undefined : decodeLastLogonRecord(record.lastLogon),
    checksumInitialized: optionalBoolean(record, 'checksumInitialized', context),
    manifest: record.manifest,
    localWorkspace: optionalBoolean(record, 'localWorkspace', context),
    workspacePath: optionalString(record, 'workspacePath', context),
    workspaceResumed: optionalBoolean(record, 'workspaceResumed', context),
    workspaceRebased: optionalBoolean(record, 'workspaceRebased', context),
    backupRecoveryWarning: optionalString(record, 'backupRecoveryWarning', context, 2000),
    skippedBackupCount: optionalNumber(record, 'skippedBackupCount', context),
    backupRebuilt: optionalBoolean(record, 'backupRebuilt', context)
  };
};

export type LegacyWorkspaceRecoveryStatus = {
  required: boolean;
  dirty: boolean;
  legacy: boolean;
  baseSnapshotAvailable: boolean;
  systemName: string;
  userCount: number;
  savedAtUtc: string;
  baseSharedSha256: string;
  sharedManifestSha256: string;
  sharedDataWillChange: false;
  automaticDeletion: false;
};
export const decodeLegacyWorkspaceRecoveryStatus: RuntimeDecoder<
  LegacyWorkspaceRecoveryStatus
> = value => {
  const context = 'Legacy workspace recovery',
    record = objectValue(value, context),
    baseSharedSha256 = stringValue(record.baseSharedSha256, context, '$.baseSharedSha256', 64),
    sharedManifestSha256 = stringValue(
      record.sharedManifestSha256,
      context,
      '$.sharedManifestSha256',
      64
    );
  if (
    (baseSharedSha256 && !sha256(baseSharedSha256)) ||
    (sharedManifestSha256 && !sha256(sharedManifestSha256))
  )
    throw new Error(`${context} returned an invalid cryptographic hash.`);
  const sharedDataWillChange = booleanValue(
      record.sharedDataWillChange,
      context,
      '$.sharedDataWillChange'
    ),
    automaticDeletion = booleanValue(record.automaticDeletion, context, '$.automaticDeletion');
  if (sharedDataWillChange || automaticDeletion)
    throw new Error(`${context} returned an unsafe recovery policy.`);
  return {
    required: booleanValue(record.required, context, '$.required'),
    dirty: booleanValue(record.dirty, context, '$.dirty'),
    legacy: booleanValue(record.legacy, context, '$.legacy'),
    baseSnapshotAvailable: booleanValue(
      record.baseSnapshotAvailable,
      context,
      '$.baseSnapshotAvailable'
    ),
    systemName: stringValue(record.systemName, context, '$.systemName', 200),
    userCount: numberValue(record.userCount, context, '$.userCount', 0, 1000000),
    savedAtUtc: stringValue(record.savedAtUtc, context, '$.savedAtUtc', 50),
    baseSharedSha256,
    sharedManifestSha256,
    sharedDataWillChange: false,
    automaticDeletion: false
  };
};

export type LegacyWorkspaceReviewPackage = {
  created: true;
  filename: string;
  path: string;
  sha256: string;
  createdAtUtc: string;
  sharedDataChanged: false;
  evidenceIncluded: false;
};
export const decodeLegacyWorkspaceReviewPackage: RuntimeDecoder<
  LegacyWorkspaceReviewPackage
> = value => {
  const context = 'Legacy workspace review export',
    record = objectValue(value, context),
    hash = stringValue(record.sha256, context, '$.sha256', 64),
    created = booleanValue(record.created, context, '$.created'),
    sharedDataChanged = booleanValue(record.sharedDataChanged, context, '$.sharedDataChanged'),
    evidenceIncluded = booleanValue(record.evidenceIncluded, context, '$.evidenceIncluded');
  if (!created || sharedDataChanged || evidenceIncluded || !sha256(hash))
    throw new Error(`${context} returned an unsafe or invalid package receipt.`);
  return {
    created: true,
    filename: stringValue(record.filename, context, '$.filename', 500),
    path: stringValue(record.path, context, '$.path'),
    sha256: hash,
    createdAtUtc: stringValue(record.createdAtUtc, context, '$.createdAtUtc', 50),
    sharedDataChanged: false,
    evidenceIncluded: false
  };
};

export type LegacyWorkspaceRecoveryResult = StorageVerificationResponse & {
  recoveryCompleted: true;
  archivedWorkspacePath: string;
  reviewPackage: LegacyWorkspaceReviewPackage;
};
export const decodeLegacyWorkspaceRecoveryResult: RuntimeDecoder<
  LegacyWorkspaceRecoveryResult
> = value => {
  const context = 'Legacy workspace reset',
    record = objectValue(value, context),
    verification = decodeStorageVerificationResponse(value),
    recoveryCompleted = booleanValue(record.recoveryCompleted, context, '$.recoveryCompleted');
  if (!recoveryCompleted) throw new Error(`${context} did not confirm completion.`);
  return {
    ...verification,
    recoveryCompleted: true,
    archivedWorkspacePath: stringValue(
      record.archivedWorkspacePath,
      context,
      '$.archivedWorkspacePath'
    ),
    reviewPackage: decodeLegacyWorkspaceReviewPackage(record.reviewPackage)
  };
};

export type PathMutationResponse = {
  path: string;
  collision?: boolean;
  existing?: string;
  missing?: boolean;
};
export function decodePathMutationResponse(
  field: string,
  context: string
): RuntimeDecoder<PathMutationResponse> {
  return value => {
    const record = objectValue(value, context);
    return {
      path: stringValue(record[field], context, `$.${field}`),
      collision: optionalBoolean(record, 'collision', context),
      existing: optionalString(record, 'existing', context),
      missing: optionalBoolean(record, 'missing', context)
    };
  };
}

export const decodeOrganizationList: RuntimeDecoder<string[]> = value =>
  stringArrayValue(value, 'Organization listing', '$', 1000, 200);
export const decodeOrganizationResponse: RuntimeDecoder<{ organization: string }> = value => {
  const context = 'Organization creation',
    record = objectValue(value, context);
  return { organization: stringValue(record.organization, context, '$.organization', 200) };
};

export const decodeOperationReceipt: RuntimeDecoder<{ operationId?: string }> = value => {
  const context = 'Operation receipt',
    record = objectValue(value, context);
  return { operationId: optionalString(record, 'operationId', context, 100) };
};

export type StorageOperationReceipt = {
  completed: boolean;
  running?: boolean;
  failed?: boolean;
  action?: string;
  startedAtUtc?: string;
  message?: string;
  completedAtUtc?: string;
  responseAvailable?: boolean;
  response?: string;
};
export const decodeStorageOperationReceipt: RuntimeDecoder<StorageOperationReceipt> = value => {
  const context = 'Storage operation receipt',
    record = objectValue(value, context),
    completed = booleanValue(record.completed, context, '$.completed');
  if (!completed) {
    const running =
        record.running === undefined ? false : booleanValue(record.running, context, '$.running'),
      failed =
        record.failed === undefined ? false : booleanValue(record.failed, context, '$.failed'),
      action =
        record.action === undefined
          ? undefined
          : stringValue(record.action, context, '$.action', 100),
      startedAtUtc =
        record.startedAtUtc === undefined
          ? undefined
          : stringValue(record.startedAtUtc, context, '$.startedAtUtc', 50),
      message =
        record.message === undefined
          ? undefined
          : stringValue(record.message, context, '$.message', 1000);
    if (running && failed)
      throw new Error(`${context} returned contradictory in-progress and failed states.`);
    if (startedAtUtc && Number.isNaN(Date.parse(startedAtUtc)))
      throw new Error(`${context} returned an invalid start timestamp.`);
    return { completed: false, running, failed, action, startedAtUtc, message };
  }
  const completedAtUtc = stringValue(record.completedAtUtc, context, '$.completedAtUtc', 50),
    responseAvailable = booleanValue(record.responseAvailable, context, '$.responseAvailable'),
    response = stringValue(record.response, context, '$.response', 2 * 1024 * 1024);
  if (Number.isNaN(Date.parse(completedAtUtc)))
    throw new Error(`${context} returned an invalid UTC timestamp.`);
  if (responseAvailable !== Boolean(response))
    throw new Error(`${context} returned a contradictory response state.`);
  return {
    completed: true,
    action: stringValue(record.action, context, '$.action', 100),
    completedAtUtc,
    responseAvailable,
    response
  };
};

export type LauncherControlResponse = {
  activeStorageRequests: number;
  longOperationActive: boolean;
  activeOperation?: string;
};
export const decodeLauncherControlResponse: RuntimeDecoder<LauncherControlResponse> = value => {
  const context = 'Launcher activity',
    record = objectValue(value, context);
  return {
    activeStorageRequests: numberValue(
      record.activeStorageRequests,
      context,
      '$.activeStorageRequests',
      0,
      10000
    ),
    longOperationActive: booleanValue(record.longOperationActive, context, '$.longOperationActive'),
    activeOperation: optionalString(record, 'activeOperation', context, 200)
  };
};

export type PublishResponse = {
  saved: string;
  backup?: string;
  unchanged?: boolean;
  noChanges?: boolean;
  evidenceFastPath?: boolean;
  stateHash?: string;
  publishedFiles?: number;
  completedFiles?: number;
  completionErrors?: string[];
  manifestSha256?: string;
  manifest?: unknown;
  compressedForPublication?: number;
  deferredLocalPdfs?: number;
  reusedFiles?: number;
  archivedConflicts?: number;
};
export const decodePublishResponse: RuntimeDecoder<PublishResponse> = value => {
  const context = 'Workspace publication',
    record = objectValue(value, context),
    completionErrors =
      record.completionErrors === undefined
        ? undefined
        : stringArrayValue(record.completionErrors, context, '$.completionErrors', 10000, 500),
    stateHash = optionalString(record, 'stateHash', context, 64);
  if (stateHash !== undefined && !sha256(stateHash))
    throw new Error(`${context} returned an invalid state hash.`);
  return {
    saved: stringValue(record.saved, context, '$.saved', 50),
    backup: optionalString(record, 'backup', context, 50),
    unchanged: optionalBoolean(record, 'unchanged', context),
    noChanges: optionalBoolean(record, 'noChanges', context),
    evidenceFastPath: optionalBoolean(record, 'evidenceFastPath', context),
    stateHash,
    publishedFiles: optionalNumber(record, 'publishedFiles', context),
    completedFiles: optionalNumber(record, 'completedFiles', context),
    completionErrors,
    manifestSha256: optionalString(record, 'manifestSha256', context, 64),
    manifest: record.manifest,
    compressedForPublication: optionalNumber(record, 'compressedForPublication', context),
    deferredLocalPdfs: optionalNumber(record, 'deferredLocalPdfs', context),
    reusedFiles: optionalNumber(record, 'reusedFiles', context),
    archivedConflicts: optionalNumber(record, 'archivedConflicts', context)
  };
};

const arrayValue = (value: unknown, context: string, path: string, maxItems: number): unknown[] => {
  if (!Array.isArray(value) || value.length > maxItems)
    throw new RuntimeDecodeError(context, path, `an array with at most ${maxItems} items`);
  return value;
};

export type StoredReportResponse = { filename: string; saved: string; sha256: string };
export const decodeStoredReportResponse: RuntimeDecoder<StoredReportResponse> = value => {
  const context = 'Report storage',
    record = objectValue(value, context);
  return {
    filename: stringValue(record.filename, context, '$.filename'),
    saved: stringValue(record.saved, context, '$.saved', 100),
    sha256: stringValue(record.sha256, context, '$.sha256', 64)
  };
};

export type EvidenceLocationItem = {
  name: string;
  path: string;
  size?: number;
  lastModifiedUnixMs?: number;
  error?: string;
};
export type EvidenceLocationsResponse = {
  items: EvidenceLocationItem[];
  skippedZips?: number;
  skippedArchives?: number;
};
export const decodeEvidenceLocationsResponse: RuntimeDecoder<EvidenceLocationsResponse> = value => {
  const context = 'Evidence location listing',
    record = objectValue(value, context);
  return {
    items: arrayValue(record.items, context, '$.items', 1_000_000).map((entry, index) => {
      const path = `$.items[${index}]`,
        item = objectValue(entry, context, path);
      return {
        name: stringValue(item.name, context, `${path}.name`),
        path: stringValue(item.path, context, `${path}.path`),
        size: optionalNumber(item, 'size', context),
        lastModifiedUnixMs: optionalNumber(
          item,
          'lastModifiedUnixMs',
          context,
          Number.MIN_SAFE_INTEGER
        ),
        error: optionalText(item, 'error', context)
      };
    }),
    skippedZips: optionalNumber(record, 'skippedZips', context),
    skippedArchives: optionalNumber(record, 'skippedArchives', context)
  };
};

export type BackupListEntry = {
  filename: string;
  created?: string;
  systemName?: string;
  userCount?: number;
  valid: boolean;
  error?: string;
};
export const decodeBackupList: RuntimeDecoder<BackupListEntry[]> = value => {
  const context = 'Backup listing';
  return arrayValue(value, context, '$', 1_000_000).map((entry, index) => {
    const path = `$[${index}]`,
      item = objectValue(entry, context, path);
    return {
      filename: stringValue(item.filename, context, `${path}.filename`),
      created: optionalString(item, 'created', context, 100),
      systemName: optionalText(item, 'systemName', context),
      userCount: optionalNumber(item, 'userCount', context),
      valid: booleanValue(item.valid, context, `${path}.valid`),
      error: optionalText(item, 'error', context)
    };
  });
};

export type UnarchiveSelectionItem = {
  path: string;
  filename: string;
  folder: string;
  size: number;
};
export type UnarchiveSelectionResponse = { cancelled?: boolean; items?: UnarchiveSelectionItem[] };
export const decodeUnarchiveSelectionResponse: RuntimeDecoder<
  UnarchiveSelectionResponse
> = value => {
  const context = 'Unarchive selection',
    record = objectValue(value, context);
  return {
    cancelled: optionalBoolean(record, 'cancelled', context),
    items:
      record.items === undefined
        ? undefined
        : arrayValue(record.items, context, '$.items', 10000).map((entry, index) => {
            const path = `$.items[${index}]`,
              item = objectValue(entry, context, path);
            return {
              path: stringValue(item.path, context, `${path}.path`),
              filename: stringValue(item.filename, context, `${path}.filename`),
              folder: stringValue(item.folder, context, `${path}.folder`),
              size: numberValue(item.size, context, `${path}.size`)
            };
          })
  };
};

export type SessionUserResponse = { user?: string; fullName?: string };
export const decodeSessionUserResponse: RuntimeDecoder<SessionUserResponse> = value => {
  const context = 'Windows session user',
    record = objectValue(value, context);
  return {
    user: optionalText(record, 'user', context, 500),
    fullName: optionalText(record, 'fullName', context, 500)
  };
};

export type ShutdownControlResponse = { shutdownRequested?: boolean; reason?: string };
export const decodeShutdownControlResponse: RuntimeDecoder<ShutdownControlResponse> = value => {
  const context = 'Launcher shutdown status',
    record = objectValue(value, context);
  return {
    shutdownRequested: optionalBoolean(record, 'shutdownRequested', context),
    reason: optionalText(record, 'reason', context)
  };
};

export type StateCommitResponse = { saved: string; backup?: string; unchanged?: boolean };
export const decodeStateCommitResponse: RuntimeDecoder<StateCommitResponse> = value => {
  const context = 'Database save',
    record = objectValue(value, context);
  return {
    saved: stringValue(record.saved, context, '$.saved', 100),
    backup: optionalString(record, 'backup', context, 100),
    unchanged: optionalBoolean(record, 'unchanged', context)
  };
};

export type RestoreDrillResponse = {
  healthy: boolean;
  filename: string;
  created: string;
  systemName: string;
  userCount: number;
  contentHash: string;
  testedAtUtc: string;
  nonDestructive: true;
};
export const decodeRestoreDrillResponse: RuntimeDecoder<RestoreDrillResponse> = value => {
  const context = 'Restore drill',
    record = objectValue(value, context);
  if (record.nonDestructive !== true)
    throw new RuntimeDecodeError(context, '$.nonDestructive', 'true');
  return {
    healthy: booleanValue(record.healthy, context, '$.healthy'),
    filename: stringValue(record.filename, context, '$.filename'),
    created: stringValue(record.created, context, '$.created', 100),
    systemName: textValue(record.systemName, context, '$.systemName'),
    userCount: numberValue(record.userCount, context, '$.userCount'),
    contentHash: stringValue(record.contentHash, context, '$.contentHash', 200),
    testedAtUtc: stringValue(record.testedAtUtc, context, '$.testedAtUtc', 100),
    nonDestructive: true
  };
};

export const decodeErrorReportResponse: RuntimeDecoder<{ saved?: string }> = value => {
  const context = 'Error report',
    record = objectValue(value, context);
  return { saved: optionalString(record, 'saved', context) };
};

const listOf = <T>(
  value: unknown,
  context: string,
  path: string,
  decode: (record: Record<string, unknown>, path: string) => T
): T[] =>
  arrayValue(value, context, path, 1_000_000).map((entry, index) => {
    const itemPath = `${path}[${index}]`;
    return decode(objectValue(entry, context, itemPath), itemPath);
  });

export type ReworkRetentionResponse = {
  moved: { source: string; archived: string; bucket: string; evidenceDate: string }[];
  compressed: { source: string; compressed: string }[];
  deleted: { source: string; sha256: string; reason: string; auditRecorded?: boolean }[];
  preserved: { source: string; sha256: string; reason: string; auditRecorded?: boolean }[];
  errors: { path: string; message: string }[];
  scanned: number;
  skippedSaar: number;
  current: number;
  undated: number;
  dailyFullSweep?: boolean;
  unchangedSkipped?: number;
};
const decodeReworkRetention = (
  value: unknown,
  context: string,
  root: string
): ReworkRetentionResponse => {
  const record = objectValue(value, context, root),
    text = (item: Record<string, unknown>, key: string, path: string) =>
      stringValue(item[key], context, `${path}.${key}`),
    retained = (item: Record<string, unknown>, path: string) => ({
      source: text(item, 'source', path),
      sha256: text(item, 'sha256', path),
      reason: textValue(item.reason, context, `${path}.reason`),
      auditRecorded: optionalBoolean(item, 'auditRecorded', context)
    });
  return {
    moved: listOf(record.moved, context, `${root}.moved`, (item, path) => ({
      source: text(item, 'source', path),
      archived: text(item, 'archived', path),
      bucket: text(item, 'bucket', path),
      evidenceDate: text(item, 'evidenceDate', path)
    })),
    compressed: listOf(record.compressed, context, `${root}.compressed`, (item, path) => ({
      source: text(item, 'source', path),
      compressed: text(item, 'compressed', path)
    })),
    deleted: listOf(record.deleted, context, `${root}.deleted`, retained),
    preserved: listOf(record.preserved, context, `${root}.preserved`, retained),
    errors: listOf(record.errors, context, `${root}.errors`, (item, path) => ({
      path: text(item, 'path', path),
      message: textValue(item.message, context, `${path}.message`)
    })),
    scanned: numberValue(record.scanned, context, `${root}.scanned`),
    skippedSaar: numberValue(record.skippedSaar, context, `${root}.skippedSaar`),
    current: numberValue(record.current, context, `${root}.current`),
    undated: numberValue(record.undated, context, `${root}.undated`),
    dailyFullSweep: optionalBoolean(record, 'dailyFullSweep', context),
    unchangedSkipped: optionalNumber(record, 'unchangedSkipped', context)
  };
};
export const decodeReworkRetentionResponse: RuntimeDecoder<ReworkRetentionResponse> = value =>
  decodeReworkRetention(value, 'Rework retention', '$');

/** `scan` is decoded later by the Sync scan step; only its presence is checked here. */
export type SyncPipelineResponse = {
  retention: ReworkRetentionResponse;
  scan: unknown;
  diagnostics?: Record<string, unknown>;
};
export const decodeSyncPipelineResponse: RuntimeDecoder<SyncPipelineResponse> = value => {
  const context = 'Sync pipeline',
    record = objectValue(value, context);
  if (record.scan === undefined) throw new RuntimeDecodeError(context, '$.scan', 'a scan result');
  return {
    retention: decodeReworkRetention(record.retention, context, '$.retention'),
    scan: record.scan,
    diagnostics:
      record.diagnostics === undefined || record.diagnostics === null
        ? undefined
        : objectValue(record.diagnostics, context, '$.diagnostics')
  };
};

export type ActiveEvidenceRecoveryResponse = {
  restored: {
    userId: string;
    kind: string;
    filename: string;
    source: string;
    path: string;
    alreadyActive?: boolean;
  }[];
  errors: { userId: string; filename: string; message: string }[];
  checked: number;
};
export const decodeActiveEvidenceRecoveryResponse: RuntimeDecoder<
  ActiveEvidenceRecoveryResponse
> = value => {
  const context = 'Archive recovery',
    record = objectValue(value, context),
    text = (item: Record<string, unknown>, key: string, path: string) =>
      stringValue(item[key], context, `${path}.${key}`);
  return {
    restored: listOf(record.restored, context, '$.restored', (item, path) => ({
      userId: text(item, 'userId', path),
      kind: text(item, 'kind', path),
      filename: text(item, 'filename', path),
      source: text(item, 'source', path),
      path: text(item, 'path', path),
      alreadyActive: optionalBoolean(item, 'alreadyActive', context)
    })),
    errors: listOf(record.errors, context, '$.errors', (item, path) => ({
      userId: text(item, 'userId', path),
      filename: text(item, 'filename', path),
      message: textValue(item.message, context, `${path}.message`)
    })),
    checked: numberValue(record.checked, context, '$.checked')
  };
};

export type AuditViewResponse = {
  healthy: boolean;
  entries: number;
  files: number;
  legacyFiles: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  headHash: string;
  recent: {
    version: 1;
    sequence: number;
    timestampUtc: string;
    actor: string;
    action: string;
    previousHash: string;
    entryHash: string;
  }[];
};
/** An empty audit log sends null timestamps; they decode as absent. */
export const decodeAuditViewResponse: RuntimeDecoder<AuditViewResponse> = value => {
  const context = 'Audit log view',
    record = objectValue(value, context);
  return {
    healthy: booleanValue(record.healthy, context, '$.healthy'),
    entries: numberValue(record.entries, context, '$.entries'),
    files: numberValue(record.files, context, '$.files'),
    legacyFiles: numberValue(record.legacyFiles, context, '$.legacyFiles'),
    firstTimestamp: optionalText(record, 'firstTimestamp', context, 100),
    lastTimestamp: optionalText(record, 'lastTimestamp', context, 100),
    headHash: stringValue(record.headHash, context, '$.headHash', 64),
    recent: listOf(record.recent, context, '$.recent', (item, path) => {
      if (item.version !== 1) throw new RuntimeDecodeError(context, `${path}.version`, '1');
      return {
        version: 1 as const,
        sequence: numberValue(item.sequence, context, `${path}.sequence`),
        timestampUtc: stringValue(item.timestampUtc, context, `${path}.timestampUtc`, 100),
        actor: textValue(item.actor, context, `${path}.actor`),
        action: textValue(item.action, context, `${path}.action`),
        previousHash: stringValue(item.previousHash, context, `${path}.previousHash`, 64),
        entryHash: stringValue(item.entryHash, context, `${path}.entryHash`, 64)
      };
    })
  };
};
