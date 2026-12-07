import type { Dispatch, SetStateAction, RefObject } from 'react';
import {
  type ArchiveCandidate,
  type BrowserFileRef,
  type BrowserScanCacheState,
  type CollisionCandidate,
  type CollisionResolution,
  type CollisionStage,
  type DirectoryWithEntries,
  type DisabledStatusUpdate,
  type EvidenceHandle,
  type IdentityConflict,
  type PendingSync,
  type PortableFileRef,
  type ReactivationCandidate,
  type ReworkCandidate,
  type ScanRejection,
  type ScannedEvidence,
  type StorageHealth,
  type StorageRoot,
  type SyncCandidate,
  type SyncNewUser
} from '../application/tracker-workflow-types.ts';
import {
  type Artifact,
  type ChangeRecord,
  type RecognitionAlias,
  type SystemRecord,
  type UserRecord
} from '../domain/tracker-models.ts';
import {
  type ReworkRetentionResult,
  applyEvidenceRename,
  archiveEvidenceBatch,
  archiveFlattenedSaars,
  browserOrganizationScope,
  browserRootControlFilename,
  compressEvidenceBatch,
  hashEvidenceContainer,
  insideActiveOrganizationFolder,
  insideOrganizationIncoming,
  insideOrganizationRework,
  insidePermanentSaarArchive,
  managedEvidenceDirectory,
  normalizeEvidenceDate,
  normalizeEvidenceDateBatch,
  organizeEvidenceBatch,
  permanentSaarArchiveDirectory,
  processReworkRetention,
  refreshEvidenceLocations,
  relabelUserArtifacts,
  resolveEvidenceCollision,
  restoreActiveArchivedEvidence,
  reworkEvidenceBatch,
  saarAccountDate,
  withStorageBatchTimeout
} from './evidence-storage.ts';
import { type SaarReadResult } from '../application/saar-reader.ts';
import {
  SaveGenerations,
  staleSyncReviewMessage,
  staleSyncReviewTitle,
  syncReviewIsCurrent
} from '../application/sync-review-guard.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import {
  type SyncIndexEntry,
  isSyncCancellation,
  syncIndexEntryMatches,
  syncIndexKey,
  throwIfSyncCancelled,
  unpackPortableScan
} from '../lib/sync-utils.ts';
import {
  type SyncMode,
  isLegacyImport,
  shouldReadPdfForFilenameNormalization,
  syncModeLabel
} from '../lib/sync-mode-utils.ts';
import {
  acceptsEvidenceExtension,
  evidenceFileLimit,
  inspectEvidenceBytes,
  validateReadableOrStrictEncryptedEvidence
} from '../application/evidence-validation.ts';
import {
  allEvidenceKinds,
  artifactKindFromFilename,
  artifactStorageFolder,
  canRecoverNewUserSaarFromForm,
  canonicalArtifactKind,
  canonicalEvidenceFilename,
  canonicalValidatedSaarFilename,
  disabledSaarFilename,
  evidenceFilenamePassesStorageGate,
  fileTokens,
  filenameIdentityMatches,
  filenameMatchesKind,
  identityFromFilename,
  identityKey,
  legacy8570MemoFilename,
  looksLikeEvidenceFilename,
  normalizeFilenameDate,
  organizationArtifactStorageFolder,
  organizationFrom,
  parseDate,
  pdfFilenameNeedsRework,
  validateNewUserSaarFilename,
  zipFilenameNeedsRework
} from '../lib/filename-utils.ts';
import { analyzeRenamerPdf } from './renamer-analysis.ts';
import {
  appendAudit,
  appendAudits,
  currentActor,
  isPortableRoot,
  portableRequest,
  reportOperationalError,
  requireActiveLease,
  trackerWindow
} from './storage-session.ts';
import {
  applyConfirmedUserMatches,
  retryableSyncCandidates,
  successfulMatchedProfileCount
} from '../application/sync-user-match-application.ts';
import {
  applySyncArtifactProvenance,
  automaticDatabaseCompressionCandidateIds,
  clearComplianceNotificationHistory,
  duplicateContentGroups,
  newestSaarAccountState,
  proposedNewUserArtifacts,
  reactivationSaarEligibility,
  removePreflightArchivedArtifacts,
  requiresSaarFormClassification,
  saarAccountMetadata,
  saarAccountMetadataChanged,
  sameYearSupportingEvidenceEligible,
  shouldDisableUserFromSaarState
} from '../application/workflow-utils.ts';
import { approvedNewUserRecord } from '../application/sync-review-utils.ts';
import { changeDescription } from '../domain/change-description.ts';
import {
  classifyEvidenceCollision,
  distinctByPath,
  findLoosePdfZipCollisions,
  retainUnfinishedCleanup,
  selectLoosePdfCleanupCandidates,
  selectSupersededEvidence,
  shouldReopenCleanupReview,
  supersedingEvidenceApproval
} from '../lib/cleanup-utils.ts';
import {
  commitSyncRuns,
  organizationArtifactDirectory,
  organizationIncomingDirectory,
  persistSyncJob,
  portableFile,
  readBrowserSyncIndex,
  readManifest,
  renamerCandidateLimit,
  renamerReadConcurrency,
  saarReadConcurrency,
  scanPathKey,
  warnAuditFailure,
  withStorageMutationTimeout,
  writeBrowserSyncIndex
} from './system-storage.ts';
import { completedSaarsInScan } from '../application/signed-saar-routing.ts';
import { complianceTimeZoneFor } from '../lib/compliance-time-zone.ts';
import { createEvidenceRechecker } from '../application/evidence-recheck.ts';
import { createSyncJob, type SyncJobCheckpoint } from '../application/sync-job-state.ts';
import type { createSyncDigests } from '../application/sync-file-digests.ts';
import type { ProcessingStatus } from '../components/ProcessingPanel.tsx';
import { defaultRequirementPolicy, evidenceKindsUnder } from '../domain/requirement-policy.ts';
import {
  derivedAffiliatedOrganizations,
  normalizeAffiliatedOrganizations,
  withSaarDesignationAffiliation
} from '../lib/affiliated-organization-utils.ts';
import {
  documentNeedsFilenameNormalization,
  insideArchiveTree,
  normalizeFilenameOrganization,
  organizationFromFolderPath
} from '../application/document-renamer-utils.ts';
import { errorAuditAction, errorDetail, oneLineText as oneLine } from '../lib/error-utils.ts';
import { evidenceValidationCacheVersion } from '../lib/version.ts';
import {
  filenameExtractionProvenance,
  mergeExtractionProvenance,
  saarExtractionProvenance
} from '../application/extraction-provenance.ts';
import { indexEvidenceByIdentity, matchingEvidenceForUser } from '../lib/evidence-match-utils.ts';
import {
  keepScanAfterRenames,
  renamedEvidenceNeedsRescan
} from '../application/renamed-evidence.ts';
import { mapWithConcurrency } from '../lib/concurrency-utils.ts';
import {
  newestArtifactFor,
  newestMatch,
  requiredKinds,
  statusFor
} from '../application/user-status-utils.ts';
import { normalizePrivilegedTypes } from '../lib/privileged-type-utils.ts';
import { notify } from '../components/NotificationCenter.tsx';
import { possibleExistingUserMatches } from '../application/user-match-service.ts';
import { recordsFingerprint } from '../application/last-results.ts';
import { renamerProposalState } from '../application/renamer-review-service.ts';
import { runEvidenceMoveBatches } from '../application/evidence-move-batch.ts';
import { saarEmailAdmission } from '../lib/saar-ingest-utils.ts';
import { sha256Hex } from '../application/backup-utils.ts';
import { showOperationalError, uid, validEmail } from './page-helpers.ts';
import { startLauncherProtectedOperation } from '../infrastructure/launcher-session-client.ts';
import { verifySyncProvenance } from '../lib/provenance-utils.ts';
import { withReadRetry } from '../lib/operation-timeout.ts';
import { withoutReworkMarker } from '../lib/rework-marker.ts';

/** Sync checkpoints by system, kept across renders so an interrupted Sync can resume. */
export const activeSyncJobs = new Map<string, SyncJobCheckpoint>();

function identityOrganizationKey(last: string, first: string, organization: string) {
  return `${identityKey(last, first)}\u0000${oneLine(organization).toUpperCase()}`;
}

/** What the Sync workflow uses from the page: its current state, setters, refs, and page operations. */
export type SyncSessionContext = {
  effectiveSelected: string;
  failProcessing: (phase: string, detail: string) => void;
  finishProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
  hashPdfOnce: (
    item: {
      ref: EvidenceHandle;
      path: string;
      filename: string;
      size?: number;
      lastModifiedUnixMs?: number;
    },
    signal: AbortSignal
  ) => Promise<string>;
  lastActivity: RefObject<number>;
  pendingSync: PendingSync | null;
  pendingSyncBySystem: RefObject<Map<string, PendingSync>>;
  readSaarOnce: (
    evidence: { ref: EvidenceHandle; path: string; size?: number; lastModifiedUnixMs?: number },
    signal: AbortSignal,
    recover: boolean
  ) => Promise<SaarReadResult>;
  recognitionAliases: RecognitionAlias[];
  rememberSyncReview: (
    systemId: string,
    review: PendingSync | null,
    baseSystems?: SystemRecord[],
    baseUsers?: UserRecord[]
  ) => void;
  saveGenerations: SaveGenerations;
  setModal: (modal: 'sync-review' | null) => void;
  setPendingSync: Dispatch<SetStateAction<PendingSync | null>>;
  setProcessing: (action: SetStateAction<ProcessingStatus | null>) => void;
  setSelected: Dispatch<SetStateAction<string>>;
  setSessionMessage: Dispatch<SetStateAction<string>>;
  setSessionState: (state: 'blocked') => void;
  setSyncRunning: Dispatch<SetStateAction<boolean>>;
  setSyncText: Dispatch<SetStateAction<string>>;
  setSystems: Dispatch<SetStateAction<SystemRecord[]>>;
  setUsers: Dispatch<SetStateAction<UserRecord[]>>;
  startProcessing: (
    title: string,
    phase: string,
    total?: number,
    unit?: string | number,
    legacyUnit?: string
  ) => void;
  syncAbort: RefObject<AbortController | null>;
  syncDigests: RefObject<ReturnType<typeof createSyncDigests>>;
  syncInProgress: RefObject<boolean>;
  syncSignatureRequirement: (
    systemId: string,
    filename: string,
    path: string
  ) => string | undefined;
  systems: SystemRecord[];
  updateHealth: (systemId: string, update: Partial<StorageHealth>) => void;
  updateProcessing: (
    phase: string,
    processed: number,
    total?: number,
    detail?: string,
    unit?: string
  ) => void;
  users: UserRecord[];
  writeSystemManifest: (
    h: StorageRoot,
    systemId: string,
    nextSystems?: SystemRecord[],
    nextUsers?: UserRecord[],
    signal?: AbortSignal,
    nextAliases?: RecognitionAlias[]
  ) => Promise<{ saved: string; backup: string; unchanged: boolean }>;
};

/**
 * The Sync workflow: scan the mapped folder, review, and apply. The page calls this on every render, so each
 * function sees that render's state, as it did when these were declared inside the page component.
 */
export function createSyncSession(context: SyncSessionContext) {
  const {
    effectiveSelected,
    failProcessing,
    finishProcessing,
    hashPdfOnce,
    lastActivity,
    pendingSync,
    pendingSyncBySystem,
    readSaarOnce,
    recognitionAliases,
    rememberSyncReview,
    saveGenerations,
    setModal,
    setPendingSync,
    setProcessing,
    setSelected,
    setSessionMessage,
    setSessionState,
    setSyncRunning,
    setSyncText,
    setSystems,
    setUsers,
    startProcessing,
    syncAbort,
    syncDigests,
    syncInProgress,
    syncSignatureRequirement,
    systems,
    updateHealth,
    updateProcessing,
    users,
    writeSystemManifest
  } = context;

  async function scan(
    dir: StorageRoot,
    onProgress?: (processed: number, total?: number, filename?: string) => void,
    signal?: AbortSignal,
    found: string[] = [],
    depth = 0,
    handles = new Map<string, EvidenceHandle>(),
    rejected: ScanRejection[] = [],
    counter = { value: 0 },
    evidence: ScannedEvidence[] = [],
    relativeDirectory = '',
    forceFull = false,
    browserCache?: BrowserScanCacheState,
    includeSaarHistory = false,
    organization?: string,
    legacyImport = false,
    portablePayload?: unknown
  ) {
    throwIfSyncCancelled(signal);
    if (depth === 0) syncDigests.current.clear();
    if (!isPortableRoot(dir) && !forceFull)
      throw new Error(
        'Routine Sync requires the portable app local workspace. Select Full Rescan to scan a mapped folder.'
      );
    if (isPortableRoot(dir)) {
      const query = `scan?rules=${encodeURIComponent(evidenceValidationCacheVersion)}&full=${forceFull ? '1' : '0'}&legacy=${legacyImport ? '1' : '0'}${organization ? `&organization=${encodeURIComponent(organization)}` : ''}`,
        raw = portablePayload ?? (await (await portableRequest(dir, query, { signal })).json()),
        payload = unpackPortableScan<{
          name: string;
          path: string;
          size?: number;
          lastModifiedUnixMs?: number;
          accepted?: boolean;
          error?: string;
          unchanged?: boolean;
          encryptedPdf?: boolean;
          externalSharedAddition?: boolean;
        }>(raw),
        items = payload.items,
        runId = payload.runId;
      throwIfSyncCancelled(signal);
      let unchanged = 0,
        validated = 0,
        ignored = 0;
      onProgress?.(0, items.length);
      // Start the browser content checks in Sync order; the rechecker reads several files at once and the loop below still records results in order.
      const recheck = createEvidenceRechecker(dir.name, signal),
        entries = items.map(item => {
          const cleanName = oneLine(item.name),
            cleanPath = String(item.path)
              .replace(/[\r\n\u0000]/g, '')
              .trim(),
            ref: PortableFileRef = {
              kind: 'portable',
              systemId: dir.systemId,
              path: cleanPath,
              name: cleanName
            },
            check =
              !insideArchiveTree(cleanPath) &&
              !insidePermanentSaarArchive(cleanPath) &&
              acceptsEvidenceExtension(cleanName) &&
              !!cleanPath &&
              cleanPath.length <= 32767 &&
              item.accepted !== false &&
              !(item.unchanged && !item.encryptedPdf)
                ? recheck(
                    operationSignal => portableFile(ref, operationSignal),
                    cleanName,
                    cleanPath,
                    syncSignatureRequirement(dir.systemId, cleanName, cleanPath),
                    filenameMatchesKind(withoutReworkMarker(cleanName), 'SAAR')
                  )
                : undefined;
          check?.catch(() => undefined);
          return { item, cleanName, cleanPath, ref, check };
        });
      for (const { item, cleanName, cleanPath, ref, check } of entries) {
        throwIfSyncCancelled(signal);
        const supportedEvidence = acceptsEvidenceExtension(cleanName),
          historicalSaar =
            insidePermanentSaarArchive(cleanPath) && filenameMatchesKind(cleanName, 'SAAR');
        counter.value++;
        try {
          if (insideArchiveTree(cleanPath) || insidePermanentSaarArchive(cleanPath)) continue;
          if (!supportedEvidence) {
            ignored++;
            continue;
          }
          if (item.unchanged && !item.encryptedPdf) unchanged++;
          else validated++;
          if (!cleanPath || cleanPath.length > 32767) {
            rejected.push({
              filename: cleanName,
              reason: 'The evidence path is invalid or too long.'
            });
            continue;
          }
          if (item.accepted === false || !acceptsEvidenceExtension(cleanName)) {
            rejected.push({
              filename: cleanName,
              reason: oneLine(
                item.error ?? 'Only PDF evidence or a ZIP containing one PDF is accepted.'
              ),
              path: cleanPath,
              ref,
              unchanged: !!item.unchanged
            });
            continue;
          }
          if ((item.unchanged && !item.encryptedPdf) || historicalSaar) {
            found.push(cleanName);
            evidence.push({
              id: cleanPath,
              path: cleanPath,
              filename: withoutReworkMarker(cleanName),
              ref,
              size: item.size,
              lastModifiedUnixMs: item.lastModifiedUnixMs,
              unchanged: !!item.unchanged,
              encryptedPdf: !!item.encryptedPdf,
              externalSharedAddition: !!item.externalSharedAddition
            });
            if (!handles.has(cleanName)) handles.set(cleanName, ref);
            continue;
          }
          try {
            if (!check) throw new Error('The evidence file was not checked.');
            const result = await check;
            throwIfSyncCancelled(signal);
            syncDigests.current.record(cleanPath, {
              size: item.size ?? result.file.size,
              lastModifiedUnixMs: item.lastModifiedUnixMs ?? result.file.lastModified,
              containerSha256: result.containerSha256,
              pdfSha256: result.pdfSha256,
              encryptedPdf: result.encryptedPdf,
              pdfName: result.pdfName,
              saarFields: result.saarFields
            });
            found.push(cleanName);
            evidence.push({
              id: cleanPath,
              path: cleanPath,
              filename: withoutReworkMarker(cleanName),
              ref,
              size: item.size ?? result.file.size,
              lastModifiedUnixMs: item.lastModifiedUnixMs ?? result.file.lastModified,
              unchanged: false,
              encryptedPdf: result.encryptedPdf,
              externalSharedAddition: !!item.externalSharedAddition
            });
            if (!handles.has(cleanName)) handles.set(cleanName, ref);
          } catch (error) {
            throwIfSyncCancelled(signal);
            rejected.push({
              filename: cleanName,
              reason: error instanceof Error ? error.message : 'The evidence file is unreadable.',
              path: cleanPath,
              ref
            });
          }
        } finally {
          onProgress?.(counter.value, items.length, cleanName);
        }
      }
      return {
        files: found,
        handles,
        rejected,
        scanned: counter.value,
        evidence,
        unchanged,
        validated,
        ignored,
        runId
      };
    }
    const ownsCache = !browserCache;
    if (!browserCache)
      browserCache = {
        previous: await readBrowserSyncIndex(dir as FileSystemDirectoryHandle, forceFull),
        next: [],
        unchanged: 0,
        validated: 0,
        ignored: 0
      };
    if (depth > 25) throw new Error('Folder nesting limit exceeded');
    const historicalSaarDirectory = insidePermanentSaarArchive(relativeDirectory);
    const dailyIncomingOnly = !legacyImport && !forceFull;
    for await (const [name, entry] of (dir as DirectoryWithEntries).entries()) {
      throwIfSyncCancelled(signal);
      if (counter.value >= 100000) throw new Error('File scan limit exceeded');
      if (entry.kind === 'directory') {
        const value = name.trim().toLowerCase(),
          reworkDirectory = value === 'rework' || value.endsWith(' rework'),
          incomingDirectory = organizationIncomingDirectory(name),
          artifactDirectory = organizationArtifactDirectory(name);
        if (
          reworkDirectory ||
          permanentSaarArchiveDirectory(name) ||
          historicalSaarDirectory ||
          (dailyIncomingOnly && artifactDirectory && !incomingDirectory) ||
          (managedEvidenceDirectory(name) &&
            (!permanentSaarArchiveDirectory(name) || !includeSaarHistory))
        )
          continue;
      }
      if (entry.kind === 'file') {
        if (
          historicalSaarDirectory &&
          (!acceptsEvidenceExtension(name) || !filenameMatchesKind(name, 'SAAR'))
        )
          continue;
        if (browserRootControlFilename(name)) continue;
        const cleanName = oneLine(entry.name),
          path = relativeDirectory ? `${relativeDirectory}/${cleanName}` : cleanName;
        if (
          dailyIncomingOnly &&
          !insideOrganizationIncoming(path) &&
          !insideOrganizationRework(path)
        )
          continue;
        counter.value++;
        const supportedEvidence = acceptsEvidenceExtension(cleanName),
          ref: BrowserFileRef = {
            kind: 'browser',
            path,
            name: cleanName,
            parent: dir as FileSystemDirectoryHandle,
            handle: entry as FileSystemFileHandle
          };
        try {
          const file = await ref.handle.getFile(),
            current: SyncIndexEntry = {
              path,
              name: cleanName,
              size: file.size,
              lastModifiedUnixMs: file.lastModified,
              accepted: false,
              error: '',
              encryptedPdf: false
            },
            previous = browserCache.previous.get(syncIndexKey(path)),
            reworkEvidence = insideOrganizationRework(path),
            cached =
              !(legacyImport && reworkEvidence) &&
              !!previous &&
              syncIndexEntryMatches(previous, current);
          if (!supportedEvidence) {
            browserCache.ignored++;
            browserCache.next.push({
              ...current,
              accepted: false,
              error: 'Only PDF evidence or a ZIP containing one PDF is accepted.'
            });
            continue;
          }
          if (cached) {
            browserCache.unchanged++;
            current.accepted = previous.accepted;
            current.error = previous.error;
            current.encryptedPdf = previous.encryptedPdf;
          } else if (historicalSaarDirectory) {
            browserCache.validated++;
            current.accepted = true;
          } else {
            browserCache.validated++;
            let cacheable = true;
            try {
              if (!acceptsEvidenceExtension(cleanName))
                throw new Error('Only PDF evidence or a ZIP containing one PDF is accepted.');
              if (file.size > evidenceFileLimit)
                throw new Error('The file exceeds the 100 MB evidence limit.');
              current.encryptedPdf = await withReadRetry(
                async operationSignal => {
                  const retryFile = await ref.handle.getFile(),
                    inspected = inspectEvidenceBytes(
                      cleanName,
                      new Uint8Array(await retryFile.arrayBuffer())
                    ),
                    encryptedPdf = await validateReadableOrStrictEncryptedEvidence(
                      inspected,
                      withoutReworkMarker(cleanName),
                      path,
                      '',
                      undefined,
                      {
                        signatureRequiredFor: syncSignatureRequirement(
                          effectiveSelected,
                          cleanName,
                          path
                        )
                      }
                    );
                  throwIfSyncCancelled(operationSignal);
                  return encryptedPdf;
                },
                {
                  timeoutMs: 30000,
                  retryTimeoutMs: 60000,
                  signal,
                  message: `${cleanName} could not be validated within 30 seconds.`,
                  retryMessage: `${cleanName} could not be validated after one retry within 60 seconds.`
                }
              );
              throwIfSyncCancelled(signal);
              current.accepted = true;
            } catch (error) {
              throwIfSyncCancelled(signal);
              current.error =
                error instanceof Error
                  ? oneLine(error.message)
                  : 'The evidence file is unreadable.';
              if (
                error instanceof DOMException &&
                ['NotAllowedError', 'NotReadableError', 'SecurityError'].includes(error.name)
              )
                cacheable = false;
            }
            const after = await ref.handle.getFile();
            if (after.size !== current.size || after.lastModified !== current.lastModifiedUnixMs) {
              current.accepted = false;
              current.error = 'The evidence file changed during Sync. Run Sync again.';
              rejected.push({ filename: cleanName, reason: current.error, path, ref });
              continue;
            }
            if (!cacheable) {
              rejected.push({
                filename: cleanName,
                reason: current.error || 'The evidence file could not be read.',
                path,
                ref
              });
              continue;
            }
          }
          browserCache.next.push(current);
          if (!current.accepted) {
            rejected.push({
              filename: cleanName,
              reason: current.error || 'The evidence file is unreadable.',
              path,
              ref,
              unchanged: cached
            });
            continue;
          }
          found.push(cleanName);
          evidence.push({
            id: path,
            path,
            filename: withoutReworkMarker(cleanName),
            ref,
            size: file.size,
            lastModifiedUnixMs: file.lastModified,
            unchanged: cached,
            encryptedPdf: !!current.encryptedPdf
          });
          if (!handles.has(cleanName)) handles.set(cleanName, ref);
        } catch (error) {
          throwIfSyncCancelled(signal);
          if (supportedEvidence)
            rejected.push({
              filename: cleanName,
              reason: error instanceof Error ? error.message : 'The evidence file is unreadable.',
              path,
              ref
            });
          else browserCache.ignored++;
        } finally {
          onProgress?.(counter.value, undefined, cleanName);
        }
      } else
        await scan(
          entry as FileSystemDirectoryHandle,
          onProgress,
          signal,
          found,
          depth + 1,
          handles,
          rejected,
          counter,
          evidence,
          relativeDirectory ? `${relativeDirectory}/${name}` : name,
          forceFull,
          browserCache,
          includeSaarHistory,
          organization,
          legacyImport
        );
    }
    if (ownsCache)
      try {
        await writeBrowserSyncIndex(dir as FileSystemDirectoryHandle, browserCache.next);
      } catch (error) {
        void reportOperationalError(
          'Shared Sync index save failed; validated scan results remain usable.',
          error,
          trackerWindow().__activeSystemId,
          { audit: false }
        );
      }
    if (ownsCache && rejected.length)
      void reportOperationalError(
        `Sync scan recorded ${rejected.length} rejected or unreadable file${rejected.length === 1 ? '' : 's'}.`,
        new Error(rejected.map(item => `${item.path}: ${item.reason}`).join('\n')),
        trackerWindow().__activeSystemId,
        { audit: false }
      );
    return {
      files: found,
      handles,
      rejected,
      scanned: counter.value,
      evidence,
      unchanged: browserCache.unchanged,
      validated: browserCache.validated,
      ignored: browserCache.ignored,
      runId: undefined as string | undefined
    };
  }

  function duplicateArchiveCandidates(
    usersToCheck: UserRecord[],
    evidence: ScannedEvidence[],
    updates: SyncCandidate[],
    mappedFolderName = ''
  ) {
    const archiveCandidates: ArchiveCandidate[] = [],
      evidenceByIdentity = new Map<string, ScannedEvidence[]>(),
      updateIds = new Map(
        updates.map(candidate => [
          `${candidate.userId}\0${candidate.kind}\0${candidate.filename.toUpperCase()}`,
          candidate.id
        ])
      );
    for (const item of evidence) {
      const identity = identityFromFilename(item.filename);
      if (!identity) continue;
      const key = identityKey(identity.last, identity.first),
        group = evidenceByIdentity.get(key);
      if (group) group.push(item);
      else evidenceByIdentity.set(key, [item]);
    }
    for (const user of usersToCheck) {
      const identityEvidence = (
        evidenceByIdentity.get(identityKey(user.last, user.first)) ?? []
      ).filter(
        item =>
          organizationFromFolderPath(item.path, mappedFolderName, {
            last: user.last,
            first: user.first
          }).toUpperCase() === user.organization.toUpperCase()
      );
      for (const kind of requiredKinds(user)) {
        const matches = identityEvidence.filter(
            item =>
              filenameMatchesKind(item.filename, kind, user.systemId) && !!parseDate(item.filename)
          ),
          selection = selectSupersededEvidence(
            matches,
            item => parseDate(item.filename),
            item => {
              const preview = {
                ...user,
                artifacts: [
                  ...user.artifacts.filter(
                    artifact => canonicalArtifactKind(artifact.kind) !== kind
                  ),
                  { kind, filename: item.filename }
                ]
              };
              return statusFor(preview, kind) === 'Current';
            },
            item => item.path,
            item => {
              const date = normalizeFilenameDate(item.filename),
                folderOrganization = organizationFromFolderPath(
                  item.path,
                  mappedFolderName || organizationFrom(item.filename) || ''
                ),
                organization = normalizeFilenameOrganization(
                  date?.normalized ?? item.filename,
                  folderOrganization
                );
              return !date?.changed && !organization?.changed;
            }
          ),
          newest = selection.current;
        if (!newest) continue;
        const storedFilename = newestArtifactFor(user, kind)?.filename ?? '',
          approval = supersedingEvidenceApproval(
            storedFilename,
            newest.filename,
            updateIds.get(`${user.id}\0${kind}\0${newest.filename.toUpperCase()}`)
          );
        if (!approval) continue;
        for (const item of selection.superseded)
          archiveCandidates.push({
            id: `archive:${user.id}:${kind}:${item.id}`,
            userId: user.id,
            kind,
            filename: item.filename,
            path: item.path,
            currentFilename: newest.filename,
            requiresCandidateId: approval.requiresCandidateId,
            ref: item.ref
          });
      }
    }
    return distinctByPath(archiveCandidates);
  }

  async function syncMapped(
    systemId: string,
    h: StorageRoot,
    baseSystems = systems,
    baseUsers = users,
    forceFull = false,
    organization?: string,
    syncMode: SyncMode = 'daily'
  ) {
    if (syncAbort.current) return;
    const controller = new AbortController();
    syncAbort.current = controller;
    syncInProgress.current = true;
    lastActivity.current = Date.now();
    setSyncRunning(true);
    let finishLauncherOperation: (() => void) | undefined;
    setSyncText('Scanning…');
    const scopeLabel = organization ? `${organization} Organization` : 'Entire System',
      legacyImport = isLegacyImport(syncMode),
      modeLabel = syncModeLabel(syncMode);
    const syncJob = createSyncJob(isPortableRoot(h) ? h.systemId : systemId, modeLabel, scopeLabel);
    activeSyncJobs.set(systemId, syncJob);
    startProcessing(
      forceFull ? `${scopeLabel} ${modeLabel} Full Rescan` : `${scopeLabel} ${modeLabel}`,
      'Loading the Local JSON Database',
      undefined,
      'files'
    );
    try {
      finishLauncherOperation = await startLauncherProtectedOperation();
      const prior = pendingSyncBySystem.current.get(systemId);
      if (prior) await commitSyncRuns(h, prior.syncRunIds);
      pendingSyncBySystem.current.delete(systemId);
      setPendingSync(null);
      rememberSyncReview(systemId, null);
      await persistSyncJob(h, syncJob);
      const shared = await readManifest(h, controller.signal, true);
      throwIfSyncCancelled(controller.signal);
      const currentSystem = baseSystems.find(s => s.id === systemId),
        sourceSystem = shared?.systems[0] ?? currentSystem;
      // Sync files and proposes users only for the types this system knows; another system's custom type stays unmatched.
      const syncKinds = evidenceKindsUnder(
        sourceSystem?.requirementPolicy ?? defaultRequirementPolicy
      );
      if (!sourceSystem) throw new Error('The selected information system could not be loaded.');
      let sourceUsers = (
        shared?.users.filter(u => u.systemId === sourceSystem.id) ??
        baseUsers.filter(u => u.systemId === sourceSystem.id)
      ).map(user => ({ ...user, artifacts: [...user.artifacts] }));
      if (forceFull) {
        updateProcessing(
          'Recovering Active Associated Evidence',
          0,
          sourceUsers.length,
          organization
            ? `Checking ${organization} Archive folders for evidence still associated with active users.`
            : 'Checking organization Archive folders for evidence still associated with active users.',
          'users'
        );
        const recovery = await restoreActiveArchivedEvidence(
          h,
          sourceUsers,
          controller.signal,
          organization
        );
        sourceUsers = recovery.users;
        throwIfSyncCancelled(controller.signal);
        const recoveredMoves = recovery.result.restored.filter(item => !item.alreadyActive);
        if (recoveredMoves.length || recovery.result.errors.length) {
          const actions = [
            ...recoveredMoves.map(
              item =>
                `RESTORE ACTIVE ASSOCIATED EVIDENCE: ${item.source} moved to ${item.path}; user ${item.userId}; artifact ${item.kind}; recorded association retained`
            ),
            ...recovery.result.errors.map(item =>
              errorAuditAction(
                `Active associated evidence recovery failed for ${item.filename}.`,
                item.message
              )
            )
          ];
          warnAuditFailure(await appendAudits(actions, sourceSystem.id));
        }
      }
      updateProcessing(
        'Applying Archive Preflight',
        0,
        undefined,
        organization
          ? `Checking only Organizations/${organization} within the selected Sync coverage.`
          : legacyImport || forceFull
            ? 'Checking the selected scope for retention and storage repair.'
            : 'Checking organization-root intake files, including REWORK files, without walking active evidence folders.',
        'files'
      );
      let retention: ReworkRetentionResult,
        portablePipelineScan: unknown,
        portablePipelineDiagnostics: Record<string, unknown> | undefined;
      if (isPortableRoot(h)) {
        await requireActiveLease(h);
        const query = `sync-pipeline?rules=${encodeURIComponent(evidenceValidationCacheVersion)}&full=${forceFull ? '1' : '0'}&legacy=${legacyImport ? '1' : '0'}${organization ? `&organization=${encodeURIComponent(organization)}` : ''}`,
          response = await portableRequest(h, query, { method: 'POST', signal: controller.signal }),
          pipeline = (await response.json()) as {
            retention: ReworkRetentionResult;
            scan: unknown;
            diagnostics?: Record<string, unknown>;
          };
        retention = pipeline.retention;
        portablePipelineScan = pipeline.scan;
        portablePipelineDiagnostics = pipeline.diagnostics;
      } else {
        if (!forceFull)
          throw new Error(
            'Routine Sync requires the portable app local workspace. Select Full Rescan to scan a mapped folder.'
          );
        retention = await processReworkRetention(
          h,
          controller.signal,
          forceFull,
          organization,
          legacyImport
        );
      }
      throwIfSyncCancelled(controller.signal);
      const retentionAudits = [
        ...retention.moved.map(
          item =>
            `${item.bucket === 'Unaccepted File Format' ? 'UNACCEPTED FILE FORMAT' : 'ARCHIVE PREFLIGHT'}: ${item.source} moved to ${item.archived}; evidence date ${item.evidenceDate}; destination ${item.bucket}; filename preserved`
        ),
        ...(retention.compressed ?? []).map(
          item =>
            `ARCHIVE COMPRESSION: ${item.source} converted to verified one-PDF ZIP ${item.compressed}; source PDF removed after ZIP verification`
        ),
        ...(retention.preserved ?? [])
          .filter(item => !item.auditRecorded)
          .map(
            item =>
              `PRESERVE OPERATOR-MARKED INCOMPLETE EVIDENCE: ${item.source}; SHA-256 ${item.sha256}; reason ${item.reason}`
          ),
        ...retention.errors.map(item =>
          errorAuditAction(`Archive preflight failed for ${item.path}.`, item.message)
        )
      ];
      if (retentionAudits.length)
        warnAuditFailure(await appendAudits(retentionAudits, sourceSystem.id));
      updateProcessing(
        'Discovering and Validating Files',
        0,
        undefined,
        'The file total will appear after folder discovery.',
        'files'
      );
      let lastReported = 0;
      const scanProgress = (processed: number, total?: number, filename?: string) => {
        if (
          processed === 0 ||
          processed === 1 ||
          processed === total ||
          processed - lastReported >= 5
        ) {
          lastReported = processed;
          updateProcessing(
            'Discovering and Validating Files',
            processed,
            total,
            filename ? `Processing: ${oneLine(filename).slice(0, 120)}` : undefined,
            'files'
          );
        }
      };
      /** Starts the progress count again before an incremental rescan, so its first files are reported. */
      const resetScanProgress = () => {
        lastReported = 0;
      };
      sourceUsers = removePreflightArchivedArtifacts(
        sourceUsers,
        retention.moved,
        new Date().toISOString(),
        currentActor()
      );
      const browserScope =
          organization && !isPortableRoot(h)
            ? await browserOrganizationScope(h, organization)
            : undefined,
        scanRoot: StorageRoot = browserScope?.directory ?? h,
        scanRelative = browserScope?.path ?? '',
        scanStarted = performance.now();
      let scanResult = await scan(
        scanRoot,
        scanProgress,
        controller.signal,
        [],
        0,
        new Map<string, EvidenceHandle>(),
        [],
        { value: 0 },
        [],
        scanRelative,
        forceFull,
        undefined,
        false,
        organization,
        legacyImport,
        portablePipelineScan
      );
      const scanDurationMs = Math.max(0, Math.round(performance.now() - scanStarted)),
        syncRunIds: string[] = [];
      if (scanResult.runId) syncRunIds.push(scanResult.runId);
      if (portablePipelineDiagnostics)
        console.info('A.U.D.I.T. Sync performance', portablePipelineDiagnostics);
      for (const moved of retention.moved)
        if (moved.bucket === 'Unaccepted File Format')
          scanResult.rejected.push({
            filename: moved.source.split('/').pop() ?? moved.source,
            path: moved.archived,
            reason:
              'Unaccepted File Format: only PDF evidence or a ZIP containing exactly one PDF is accepted. The file was renamed with REWORK_ in its organization folder.'
          });
      for (const error of retention.errors)
        scanResult.rejected.push({
          filename: error.path.split('/').pop() ?? error.path,
          path: error.path,
          reason: `Archive preflight failed: ${error.message}`
        });
      const reworkValidatedPaths = new Set(
          [...scanResult.evidence, ...scanResult.rejected].flatMap(item =>
            item.path && insideOrganizationRework(item.path) ? [scanPathKey(item.path)] : []
          )
        ),
        trackReworkValidation = () => {
          for (const item of [...scanResult.evidence, ...scanResult.rejected])
            if (item.path && insideOrganizationRework(item.path))
              reworkValidatedPaths.add(scanPathKey(item.path));
        };
      const invalidZipCorrections: ReworkCandidate[] = scanResult.evidence
          .filter(item => {
            if (
              insidePermanentSaarArchive(item.path) ||
              insideOrganizationRework(item.path) ||
              !/\.zip$/i.test(item.filename)
            )
              return false;
            const folderOrganization = organizationFromFolderPath(
              item.path,
              h.name,
              identityFromFilename(item.filename)
            );
            return (
              zipFilenameNeedsRework(item.filename, folderOrganization, systemId) &&
              !canonicalEvidenceFilename(item.filename, folderOrganization, systemId)
            );
          })
          .map(item => ({
            id: `rework:${item.id}`,
            filename: item.filename,
            path: item.path,
            reason:
              'Invalid ZIP filename: the compressed evidence is missing or has ambiguous Last Name, First Name, organization, artifact type, or complete date metadata. Extract its PDF to Rework for manual correction.',
            ref: item.ref
          })),
        invalidZipPaths = new Set(
          invalidZipCorrections.map(candidate => scanPathKey(candidate.path))
        );
      const normalizableByPath = new Map<string, ScannedEvidence>();
      for (const item of scanResult.evidence)
        if (!insidePermanentSaarArchive(item.path) && !invalidZipPaths.has(scanPathKey(item.path)))
          normalizableByPath.set(scanPathKey(item.path), item);
      for (const rejected of scanResult.rejected)
        if (
          (legacyImport || !rejected.unchanged) &&
          rejected.path &&
          !insidePermanentSaarArchive(rejected.path) &&
          !invalidZipPaths.has(scanPathKey(rejected.path)) &&
          rejected.ref &&
          acceptsEvidenceExtension(rejected.filename) &&
          looksLikeEvidenceFilename(rejected.filename, systemId)
        )
          normalizableByPath.set(scanPathKey(rejected.path), {
            id: rejected.path,
            path: rejected.path,
            filename: withoutReworkMarker(rejected.filename),
            ref: rejected.ref,
            unchanged: rejected.unchanged
          });
      const filenameRenames = Array.from(normalizableByPath.values())
        .filter(item => !legacy8570MemoFilename(item.filename))
        .map(item => {
          const dateNormalization = normalizeFilenameDate(item.filename),
            dated = dateNormalization?.normalized ?? item.filename,
            identity = identityFromFilename(item.filename),
            deferSaarOrganization =
              filenameMatchesKind(item.filename, 'SAAR') &&
              (!identity ||
                ['LAST', 'FIRST'].includes(identity.last.toUpperCase()) ||
                ['LAST', 'FIRST'].includes(identity.first.toUpperCase())),
            folderOrganization = organizationFromFolderPath(item.path, h.name),
            organizationNormalization =
              deferSaarOrganization || !identity || !artifactKindFromFilename(dated, systemId)
                ? undefined
                : normalizeFilenameOrganization(dated, folderOrganization),
            fallbackTarget = organizationNormalization?.normalized ?? dated,
            canonicalTarget =
              deferSaarOrganization || !identity
                ? undefined
                : canonicalEvidenceFilename(fallbackTarget, folderOrganization, systemId),
            target = canonicalTarget ?? fallbackTarget,
            reasons = [
              dateNormalization?.changed ? 'date' : '',
              organizationNormalization?.changed ? 'organization folder' : '',
              canonicalTarget && canonicalTarget.toUpperCase() !== fallbackTarget.toUpperCase()
                ? 'canonical artifact format'
                : ''
            ].filter(Boolean);
          return { item, target, folderOrganization, reasons };
        })
        .filter(
          entry =>
            entry.reasons.length > 0 &&
            entry.target.toUpperCase() !== entry.item.filename.toUpperCase()
        );
      const normalizationCollisionPaths = new Set<string>(),
        normalizedSourcePaths = new Set<string>(),
        collisionDrafts: {
          stage: CollisionStage;
          incoming: ScannedEvidence;
          targetPath: string;
          targetFilename: string;
          targetFolder?: string;
        }[] = [],
        normalizationAudits: string[] = [],
        normalizationFailures: ScanRejection[] = [],
        renamedForVerification: ScannedEvidence[] = [];
      let renamedDuringSync = 0;
      // A REWORK-marked file whose unmarked name now passes every storage rule loses the marker and is filed like new intake.
      for (const item of scanResult.evidence.filter(
        entry =>
          insideOrganizationRework(entry.path) &&
          evidenceFilenamePassesStorageGate(
            entry.filename,
            organizationFromFolderPath(entry.path, h.name, identityFromFilename(entry.filename)),
            systemId
          )
      )) {
        throwIfSyncCancelled(controller.signal);
        const previousPath = item.path;
        try {
          const result = await withStorageMutationTimeout(
            `Clearing REWORK from ${item.filename}`,
            () => normalizeEvidenceDate(h, item, item.filename),
            controller.signal
          );
          if (result.collisionPath)
            throw new Error(
              `${result.collisionPath} already exists, so the corrected file keeps its REWORK marker.`
            );
          applyEvidenceRename(item, result);
          normalizationAudits.push(
            `CLEAR REWORK MARKER: ${previousPath} renamed to ${result.path} after passing every storage rule`
          );
        } catch (error) {
          if (error instanceof SessionLeaseLostError) throw error;
          scanResult.evidence = scanResult.evidence.filter(entry => entry !== item);
          normalizationFailures.push({
            filename: previousPath.split('/').pop() ?? item.filename,
            path: previousPath,
            ref: item.ref,
            reason: `REWORK marker kept: ${errorDetail(error, 'The corrected file could not be renamed.')}`
          });
          normalizationAudits.push(
            errorAuditAction(
              `Clearing the REWORK marker failed for ${previousPath}.`,
              errorDetail(error, 'The corrected file could not be renamed.')
            )
          );
        }
      }
      const queueCollision = (
        stage: CollisionStage,
        incoming: ScannedEvidence,
        targetPath: string,
        targetFilename: string,
        targetFolder?: string
      ) => {
        const incomingPath = scanPathKey(incoming.path),
          target = scanPathKey(targetPath);
        normalizationCollisionPaths.add(incomingPath);
        if (
          !collisionDrafts.some(
            item =>
              scanPathKey(item.incoming.path) === incomingPath &&
              scanPathKey(item.targetPath) === target
          )
        )
          collisionDrafts.push({ stage, incoming, targetPath, targetFilename, targetFolder });
      };
      if (filenameRenames.length)
        await runEvidenceMoveBatches(
          filenameRenames,
          batch =>
            withStorageBatchTimeout(
              `Normalizing ${batch.length} evidence filename${batch.length === 1 ? '' : 's'}`,
              signal =>
                normalizeEvidenceDateBatch(
                  h,
                  batch.map(entry => ({ candidate: entry.item, target: entry.target })),
                  signal
                ),
              controller.signal
            ),
          (entry, outcome, index) => {
            updateProcessing(
              'Normalizing Evidence Filenames',
              index + 1,
              filenameRenames.length,
              `${entry.item.filename} → ${entry.target}`,
              'files'
            );
            const previousPath = entry.item.path;
            try {
              if (!outcome.ok) throw outcome.error;
              const result = outcome.value;
              if (result.collisionPath)
                queueCollision(
                  'Filename Normalization',
                  entry.item,
                  result.collisionPath,
                  entry.target
                );
              else {
                normalizedSourcePaths.add(scanPathKey(previousPath));
                normalizationAudits.push(
                  `NORMALIZE EVIDENCE FILENAME: ${previousPath} renamed to ${result.path}; normalized ${entry.reasons.join(' and ')}; organization ${entry.folderOrganization}`
                );
                applyEvidenceRename(entry.item, result);
                renamedDuringSync++;
                renamedForVerification.push(entry.item);
              }
            } catch (error) {
              throwIfSyncCancelled(controller.signal);
              const detail = errorDetail(error, 'The evidence filename could not be normalized.');
              normalizationFailures.push({
                filename: entry.item.filename,
                path: previousPath,
                ref: entry.item.ref,
                reason: `Normalization failed: ${detail}`
              });
              normalizationAudits.push(
                errorAuditAction(
                  `Evidence filename normalization failed for ${previousPath}.`,
                  detail
                )
              );
              console.warn(`Evidence filename normalization failed for ${previousPath}`, error);
            }
          },
          { beforeBatch: () => throwIfSyncCancelled(controller.signal) }
        );
      const syncRenamerCandidates = scanResult.evidence
        .filter(
          item =>
            shouldReadPdfForFilenameNormalization(syncMode, item.unchanged) &&
            !item.encryptedPdf &&
            !insideArchiveTree(item.path) &&
            !insidePermanentSaarArchive(item.path) &&
            !normalizationCollisionPaths.has(scanPathKey(item.path)) &&
            /\.pdf$/i.test(item.filename) &&
            documentNeedsFilenameNormalization(item.filename, item.path, h.name, systemId)
        )
        .slice(0, renamerCandidateLimit);
      if (syncRenamerCandidates.length) {
        updateProcessing(
          'Reading Nonstandard PDF Names and Dates',
          0,
          syncRenamerCandidates.length,
          `Applying the Document Renamer rules to up to ${renamerReadConcurrency} PDFs at a time.`,
          'files'
        );
        const analyzed = await mapWithConcurrency(
            syncRenamerCandidates,
            renamerReadConcurrency,
            candidate =>
              analyzeRenamerPdf(
                candidate,
                sourceUsers,
                h.name,
                recognitionAliases,
                controller.signal
              ),
            {
              signal: controller.signal,
              onCompleted: (completed, total, index) =>
                updateProcessing(
                  'Reading Nonstandard PDF Names and Dates',
                  completed,
                  total,
                  syncRenamerCandidates[index].filename,
                  'files'
                )
            }
          ),
          items = analyzed.map(result => result.item),
          plan = renamerProposalState(items);
        for (const result of analyzed)
          if (result.auditDetail) {
            normalizationFailures.push({
              filename: result.item.filename,
              path: result.item.path,
              ref: result.item.ref,
              reason: `Document Renamer analysis skipped: ${result.auditDetail}`
            });
            normalizationAudits.push(
              errorAuditAction(
                `Sync Document Renamer PDF analysis skipped ${result.item.path}.`,
                result.auditDetail
              )
            );
          }
        const eligible = items.filter(item => {
          const target = plan.targets.get(item.id);
          return (
            item.confidence === 'High' &&
            !!target &&
            target.toUpperCase() !== item.filename.toUpperCase() &&
            !plan.duplicateIds.has(item.id)
          );
        });
        await runEvidenceMoveBatches(
          eligible,
          batch =>
            withStorageBatchTimeout(
              `Renaming ${batch.length} PDF${batch.length === 1 ? '' : 's'}`,
              signal =>
                normalizeEvidenceDateBatch(
                  h,
                  batch.map(item => ({ candidate: item, target: plan.targets.get(item.id)! })),
                  signal
                ),
              controller.signal
            ),
          (item, outcome, index) => {
            const target = plan.targets.get(item.id)!,
              previousPath = item.path;
            try {
              if (!outcome.ok) throw outcome.error;
              const result = outcome.value;
              syncDigests.current.forget(previousPath);
              syncDigests.current.forget(result.path);
              if (result.collisionPath)
                queueCollision('Filename Normalization', item, result.collisionPath, target);
              else {
                normalizedSourcePaths.add(scanPathKey(previousPath));
                normalizationAudits.push(
                  `SYNC DOCUMENT RENAMER: ${previousPath} renamed to ${result.path}; content-based document type, identity, authoritative organization, and date rules passed; SHA-256 verified`
                );
                applyEvidenceRename(item, result);
                const source = scanResult.evidence.find(
                  candidate =>
                    candidate.id === item.id ||
                    scanPathKey(candidate.path) === scanPathKey(previousPath)
                );
                if (source && source !== item) applyEvidenceRename(source, result);
                renamedDuringSync++;
                renamedForVerification.push(source ?? item);
              }
            } catch (error) {
              throwIfSyncCancelled(controller.signal);
              const detail = errorDetail(
                error,
                'The Document Renamer rule could not rename this PDF.'
              );
              normalizationFailures.push({
                filename: item.filename,
                path: previousPath,
                ref: item.ref,
                reason: `Document Renamer rename failed: ${detail}`
              });
              normalizationAudits.push(
                errorAuditAction(`Sync Document Renamer rename failed for ${previousPath}.`, detail)
              );
            }
            updateProcessing(
              'Applying Document Renamer Rules',
              index + 1,
              eligible.length,
              item.filename,
              'files'
            );
          },
          { beforeBatch: () => throwIfSyncCancelled(controller.signal) }
        );
      }
      const saarReads = new Map<string, SaarReadResult>(),
        saarPreparations = legacyImport
          ? scanResult.evidence
              .filter(
                item =>
                  !insidePermanentSaarArchive(item.path) &&
                  !normalizationCollisionPaths.has(scanPathKey(item.path)) &&
                  filenameMatchesKind(item.filename, 'SAAR') &&
                  !validateNewUserSaarFilename(item.filename).valid
              )
              .map(item => {
                const identity = identityFromFilename(item.filename),
                  folderOrganization = organizationFromFolderPath(item.path, h.name, identity),
                  validation = validateNewUserSaarFilename(item.filename, {
                    organization: folderOrganization
                  });
                return { item, folderOrganization, validation };
              })
          : [],
        formSaarPreparations = saarPreparations.filter(
          entry =>
            !entry.validation.valid &&
            canRecoverNewUserSaarFromForm(entry.item.filename, {
              organization: entry.folderOrganization
            })
        );
      if (formSaarPreparations.length) {
        updateProcessing(
          'Reading New-User SAAR Identity And Date Fields',
          0,
          formSaarPreparations.length,
          `Reading fillable fields from up to ${saarReadConcurrency} SAARs at a time. Official Email text recovery is deferred until a new-user record is selected.`,
          'SAARs'
        );
        const reads = await mapWithConcurrency(
          formSaarPreparations,
          saarReadConcurrency,
          async entry => ({
            entry,
            read: await readSaarOnce(entry.item, controller.signal, false)
          }),
          {
            signal: controller.signal,
            onCompleted: (completed, total, index) =>
              updateProcessing(
                'Reading New-User SAAR Identity And Date Fields',
                completed,
                total,
                `Completed ${completed} of ${total}: ${formSaarPreparations[index].item.filename}`,
                'SAARs'
              )
          }
        );
        for (const { entry, read } of reads) saarReads.set(entry.item.id, read);
      }
      for (const entry of saarPreparations) {
        throwIfSyncCancelled(controller.signal);
        const item = entry.item,
          previousPath = item.path,
          read = saarReads.get(item.id),
          accountActionDate = read && saarAccountDate(read),
          disabled = read?.disabledBySigned === true,
          validation = entry.validation.valid
            ? entry.validation
            : validateNewUserSaarFilename(item.filename, {
                identity: read?.identity,
                organization: entry.folderOrganization || read?.organization,
                accountActionDate,
                allowDisabled: disabled
              });
        if (!validation.valid) continue;
        const dateSource = parseDate(item.filename)
            ? 'filename'
            : 'signed Part IV account-action date',
          authoritative = {
            ...validation,
            organization: entry.folderOrganization || validation.organization
          },
          target = canonicalValidatedSaarFilename(
            item.filename,
            authoritative,
            accountActionDate,
            disabled
          );
        if (!target || target.toUpperCase() === item.filename.toUpperCase()) continue;
        try {
          const result = await withStorageMutationTimeout(
            `Normalizing new-user SAAR ${item.filename}`,
            () => normalizeEvidenceDate(h, item, target),
            controller.signal
          );
          if (result.collisionPath)
            queueCollision('Filename Normalization', item, result.collisionPath, target);
          else {
            normalizedSourcePaths.add(scanPathKey(previousPath));
            renamedDuringSync++;
            renamedForVerification.push(item);
            normalizationAudits.push(
              `NORMALIZE NEW-USER SAAR: ${previousPath} renamed to ${result.path}; identity ${authoritative.identity.last}, ${authoritative.identity.first}; organization ${authoritative.organization}; role ${authoritative.role}; account status ${disabled ? 'Disabled' : 'Active'}; date ${dateSource}`
            );
            applyEvidenceRename(item, result);
          }
        } catch (error) {
          throwIfSyncCancelled(controller.signal);
          const detail = errorDetail(error, 'The SAAR filename could not be normalized.');
          normalizationFailures.push({
            filename: item.filename,
            path: previousPath,
            ref: item.ref,
            reason: `SAAR normalization failed: ${detail}`
          });
          normalizationAudits.push(
            errorAuditAction(`New-user SAAR normalization failed for ${previousPath}.`, detail)
          );
          console.warn(`New-user SAAR normalization failed for ${previousPath}`, error);
        }
      }
      if (normalizationAudits.length)
        warnAuditFailure(await appendAudits(normalizationAudits, sourceSystem.id));
      if (
        renamedDuringSync &&
        !renamedEvidenceNeedsRescan(renamedForVerification, scanResult.evidence)
      ) {
        keepScanAfterRenames(
          scanResult,
          renamedForVerification,
          normalizedSourcePaths,
          scanPathKey
        );
        trackReworkValidation();
      } else if (renamedDuringSync) {
        const earlierRejections = scanResult.rejected;
        resetScanProgress();
        updateProcessing(
          'Verifying Normalized Evidence',
          0,
          undefined,
          `${renamedDuringSync} renamed file${renamedDuringSync === 1 ? '' : 's'} will be checked in one incremental pass.`,
          'files'
        );
        scanResult = await scan(
          scanRoot,
          scanProgress,
          controller.signal,
          [],
          0,
          new Map<string, EvidenceHandle>(),
          [],
          { value: 0 },
          [],
          scanRelative,
          forceFull,
          undefined,
          false,
          organization,
          legacyImport
        );
        trackReworkValidation();
        if (scanResult.runId) syncRunIds.push(scanResult.runId);
        const known = new Set(
          scanResult.rejected.map(item => scanPathKey(item.path ?? item.filename))
        );
        for (const rejection of earlierRejections) {
          const key = scanPathKey(rejection.path ?? rejection.filename);
          if (!normalizedSourcePaths.has(key) && !known.has(key))
            scanResult.rejected.push(rejection);
        }
      }
      if (normalizationFailures.length) {
        const known = new Set(
          scanResult.rejected.map(item => scanPathKey(item.path ?? item.filename))
        );
        for (const failure of normalizationFailures)
          if (!known.has(scanPathKey(failure.path ?? failure.filename)))
            scanResult.rejected.push(failure);
      }
      const activeSaarEvidence = scanResult.evidence.filter(
          item =>
            !item.encryptedPdf &&
            !insidePermanentSaarArchive(item.path) &&
            requiresSaarFormClassification(item.filename) &&
            (legacyImport || !item.unchanged || insideOrganizationRework(item.path)) &&
            (!insideOrganizationRework(item.path) ||
              evidenceFilenamePassesStorageGate(
                item.filename,
                organizationFromFolderPath(item.path, h.name, identityFromFilename(item.filename)),
                systemId
              ))
        ),
        activeSaarCount = activeSaarEvidence.length;
      if (activeSaarCount) {
        updateProcessing(
          'Checking SAAR Form Structure',
          0,
          activeSaarCount,
          'Flattened SAAR copies are permanently archived; readable fillable forms remain active.',
          'SAARs'
        );
        const flattened = await archiveFlattenedSaars(
          h,
          activeSaarEvidence,
          controller.signal,
          (processed, total, filename) =>
            updateProcessing('Checking SAAR Form Structure', processed, total, filename, 'SAARs')
        );
        throwIfSyncCancelled(controller.signal);
        const blockedPaths = new Set([
          ...flattened.removedPaths,
          ...flattened.errors.map(item => scanPathKey(item.item.path))
        ]);
        if (blockedPaths.size)
          scanResult.evidence = scanResult.evidence.filter(
            item => !blockedPaths.has(scanPathKey(item.path))
          );
        for (const item of flattened.archived)
          scanResult.rejected.push({
            filename: item.source.split('/').pop() ?? item.source,
            path: item.archived,
            reason:
              'Flattened SAAR: the non-fillable copy was compressed when needed and moved to the permanent organization SAAR Archive.'
          });
        for (const item of flattened.errors)
          scanResult.rejected.push({
            filename: item.item.filename,
            path: item.item.path,
            ref: item.item.ref,
            reason: `SAAR form classification failed: ${item.message}`
          });
        const audits = [
          ...flattened.compressed.map(
            item =>
              `FLATTENED SAAR COMPRESSION: ${item.source} converted to verified ZIP ${item.compressed}`
          ),
          ...flattened.archived.map(
            item =>
              `FLATTENED SAAR ARCHIVE: ${item.source} moved to permanent organization SAAR Archive ${item.archived}`
          ),
          ...flattened.errors.map(item =>
            errorAuditAction(
              `Flattened SAAR classification failed for ${item.item.path}.`,
              item.message
            )
          )
        ];
        if (audits.length) warnAuditFailure(await appendAudits(audits, sourceSystem.id));
      }
      const promotedSourcePaths = new Set<string>(),
        organizationFailurePaths = new Set<string>(),
        organizationMoves = scanResult.evidence
          .filter(
            item =>
              !insidePermanentSaarArchive(item.path) &&
              !normalizationCollisionPaths.has(scanPathKey(item.path))
          )
          .map(item => {
            const folderOrganization = organizationFromFolderPath(
                item.path,
                h.name,
                identityFromFilename(item.filename)
              ),
              legacy8570 = legacy8570MemoFilename(item.filename);
            if (
              !legacy8570 &&
              !evidenceFilenamePassesStorageGate(item.filename, folderOrganization, systemId)
            )
              return;
            const kind = legacy8570
                ? '8140 Cert Memo'
                : syncKinds.find(candidate =>
                    filenameMatchesKind(item.filename, candidate, systemId)
                  ),
              folder = kind && artifactStorageFolder(kind),
              canonicalFolder =
                folder && organizationArtifactStorageFolder(folder, folderOrganization);
            return folder && canonicalFolder
              ? { item, kind: kind!, folder, canonicalFolder }
              : undefined;
          })
          .filter(
            (
              entry
            ): entry is {
              item: ScannedEvidence;
              kind: string;
              folder: string;
              canonicalFolder: string;
            } =>
              !!entry &&
              entry.item.path
                .replaceAll('\\', '/')
                .split('/')
                .slice(0, -1)
                .at(-1)
                ?.toUpperCase() !== entry.canonicalFolder.toUpperCase()
          ),
        organizationAudits: string[] = [],
        promotedForVerification: ScannedEvidence[] = [];
      let promotedRework = 0;
      if (organizationMoves.length) {
        updateProcessing(
          'Organizing Evidence by Document Type',
          0,
          organizationMoves.length,
          'Corrected evidence that passes every rule loses its REWORK marker; accepted active evidence is organized by document type.',
          'files'
        );
        await runEvidenceMoveBatches(
          organizationMoves,
          batch =>
            withStorageBatchTimeout(
              `Organizing ${batch.length} evidence file${batch.length === 1 ? '' : 's'}`,
              signal =>
                organizeEvidenceBatch(
                  h,
                  batch.map(entry => ({ candidate: entry.item, folder: entry.folder })),
                  signal
                ),
              controller.signal
            ),
          (entry, outcome, index) => {
            const source = entry.item.path,
              fromRework = insideOrganizationRework(source);
            try {
              if (!outcome.ok) throw outcome.error;
              const result = outcome.value;
              if (result.collisionPath) {
                queueCollision(
                  'Document-Type Organization',
                  entry.item,
                  result.collisionPath,
                  entry.item.filename,
                  entry.folder
                );
                organizationAudits.push(
                  `COLLISION REVIEW: ${source} and ${result.collisionPath} resolve to the same document-type destination; both files preserved`
                );
              } else if (result.path !== source) {
                promotedSourcePaths.add(scanPathKey(source));
                applyEvidenceRename(entry.item, result);
                if (fromRework) {
                  promotedRework++;
                  promotedForVerification.push(entry.item);
                }
                organizationAudits.push(
                  `${fromRework ? 'PROMOTE REWORK CORRECTION' : 'ORGANIZE EVIDENCE'}: ${source} moved to ${result.path}; document type ${entry.kind}; strict filename gate and SHA-256 verification passed`
                );
              }
            } catch (error) {
              throwIfSyncCancelled(controller.signal);
              organizationFailurePaths.add(scanPathKey(source));
              const detail = errorDetail(
                error,
                'The evidence could not be organized by document type.'
              );
              scanResult.rejected.push({
                filename: entry.item.filename,
                path: source,
                ref: entry.item.ref,
                reason: `${fromRework ? 'Rework promotion' : 'Document-type organization'} failed: ${detail}`
              });
              organizationAudits.push(
                errorAuditAction(
                  `${fromRework ? 'Rework promotion' : 'Document-type organization'} failed for ${source}.`,
                  detail
                )
              );
            }
            updateProcessing(
              'Organizing Evidence by Document Type',
              index + 1,
              organizationMoves.length,
              entry.item.filename,
              'files'
            );
          },
          { beforeBatch: () => throwIfSyncCancelled(controller.signal) }
        );
        if (organizationAudits.length)
          warnAuditFailure(await appendAudits(organizationAudits, sourceSystem.id));
      }
      if (
        promotedRework &&
        !renamedEvidenceNeedsRescan(promotedForVerification, scanResult.evidence)
      ) {
        keepScanAfterRenames(scanResult, promotedForVerification, promotedSourcePaths, scanPathKey);
        trackReworkValidation();
      } else if (promotedRework) {
        const earlierRejections = scanResult.rejected,
          organizedEvidence = scanResult.evidence.filter(
            item =>
              !insideOrganizationRework(item.path) &&
              !insideArchiveTree(item.path) &&
              !insidePermanentSaarArchive(item.path)
          );
        resetScanProgress();
        updateProcessing(
          'Verifying Promoted Rework Evidence',
          0,
          undefined,
          `${promotedRework} corrected Rework file${promotedRework === 1 ? ' is' : 's are'} being rediscovered at the canonical destination.`,
          'files'
        );
        scanResult = await scan(
          scanRoot,
          scanProgress,
          controller.signal,
          [],
          0,
          new Map<string, EvidenceHandle>(),
          [],
          { value: 0 },
          [],
          scanRelative,
          forceFull,
          undefined,
          false,
          organization,
          legacyImport
        );
        if (!forceFull)
          scanResult.evidence = distinctByPath([...scanResult.evidence, ...organizedEvidence]);
        trackReworkValidation();
        if (scanResult.runId) syncRunIds.push(scanResult.runId);
        const known = new Set(
          scanResult.rejected.map(item => scanPathKey(item.path ?? item.filename))
        );
        for (const rejection of earlierRejections) {
          const key = scanPathKey(rejection.path ?? rejection.filename);
          if (!promotedSourcePaths.has(key) && !known.has(key)) scanResult.rejected.push(rejection);
        }
      }
      for (const collision of findLoosePdfZipCollisions(
        scanResult.evidence.filter(
          item => !insidePermanentSaarArchive(item.path) && !insideOrganizationRework(item.path)
        )
      ))
        queueCollision(
          'PDF Compression',
          collision.pdf,
          collision.zip.path,
          collision.zip.filename
        );
      const collisionEvidenceByPath = new Map(
        scanResult.evidence.map(item => [scanPathKey(item.path), item])
      );
      for (const rejected of scanResult.rejected)
        if (
          rejected.path &&
          rejected.ref &&
          !collisionEvidenceByPath.has(scanPathKey(rejected.path))
        )
          collisionEvidenceByPath.set(scanPathKey(rejected.path), {
            id: rejected.path,
            path: rejected.path,
            filename: rejected.filename,
            ref: rejected.ref
          });
      const collisionPairs = collisionDrafts
          .map(draft => {
            const existing =
              collisionEvidenceByPath.get(scanPathKey(draft.targetPath)) ??
              (isPortableRoot(h)
                ? {
                    id: draft.targetPath,
                    path: draft.targetPath,
                    filename: draft.targetFilename,
                    ref: {
                      kind: 'portable' as const,
                      systemId: h.systemId,
                      path: draft.targetPath,
                      name: draft.targetFilename
                    }
                  }
                : undefined);
            if (!existing) {
              scanResult.rejected.push({
                filename: draft.incoming.filename,
                path: draft.incoming.path,
                ref: draft.incoming.ref,
                reason: `Collision review could not locate the existing destination ${draft.targetPath}. Both files remain unchanged.`
              });
              return;
            }
            const kind =
                allEvidenceKinds().find(
                  value =>
                    filenameMatchesKind(draft.targetFilename, value, systemId) ||
                    filenameMatchesKind(draft.incoming.filename, value, systemId)
                ) ?? 'Evidence',
              identity =
                identityFromFilename(draft.targetFilename) ||
                identityFromFilename(draft.incoming.filename),
              organization = organizationFromFolderPath(draft.targetPath, h.name, identity),
              matchingUsers = identity
                ? sourceUsers.filter(
                    user =>
                      identityKey(user.last, user.first) ===
                        identityKey(identity.last, identity.first) &&
                      user.organization.toUpperCase() === organization.toUpperCase()
                  )
                : [];
            return {
              ...draft,
              existing,
              kind,
              userId: matchingUsers.length === 1 ? matchingUsers[0].id : undefined
            };
          })
          .filter(
            (
              item
            ): item is {
              stage: CollisionStage;
              incoming: ScannedEvidence;
              existing: ScannedEvidence;
              targetPath: string;
              targetFilename: string;
              targetFolder?: string;
              kind: string;
              userId: string | undefined;
            } => !!item
          ),
        collisionHashTargets = distinctByPath(
          collisionPairs.flatMap(item => [item.incoming, item.existing])
        ),
        collisionHashes = new Map<string, string>(),
        collisionHashErrors = new Map<string, string>();
      if (collisionHashTargets.length) {
        const hashResults = await mapWithConcurrency(
          collisionHashTargets,
          4,
          async item => {
            try {
              return { item, sha256: await hashPdfOnce(item, controller.signal) };
            } catch (error) {
              throwIfSyncCancelled(controller.signal);
              return {
                item,
                error: errorDetail(
                  error,
                  'The PDF content could not be hashed for collision review.'
                )
              };
            }
          },
          {
            signal: controller.signal,
            onCompleted: (completed, total, index) =>
              updateProcessing(
                'Classifying File Collisions',
                completed,
                total,
                collisionHashTargets[index].filename,
                'files'
              )
          }
        );
        for (const result of hashResults)
          if ('sha256' in result)
            collisionHashes.set(scanPathKey(result.item.path), result.sha256!);
          else
            collisionHashErrors.set(
              scanPathKey(result.item.path),
              result.error ?? 'The PDF content could not be hashed.'
            );
      }
      const collisionCandidates: CollisionCandidate[] = collisionPairs.map((item, index) => {
          const incomingSha256 = collisionHashes.get(scanPathKey(item.incoming.path)),
            existingSha256 = collisionHashes.get(scanPathKey(item.existing.path)),
            errors = [
              collisionHashErrors.get(scanPathKey(item.incoming.path)),
              collisionHashErrors.get(scanPathKey(item.existing.path))
            ].filter(Boolean);
          return {
            id: `collision:${index}:${scanPathKey(item.incoming.path)}`,
            stage: item.stage,
            classification: classifyEvidenceCollision(incomingSha256, existingSha256),
            kind: item.kind,
            userId: item.userId,
            incoming: item.incoming,
            existing: item.existing,
            targetPath: item.targetPath,
            targetFilename: item.targetFilename,
            targetFolder: item.targetFolder,
            incomingSha256,
            existingSha256,
            hashError: errors.join(' ') || undefined
          };
        }),
        collisionReviewPaths = new Set(
          collisionCandidates.flatMap(candidate => [
            scanPathKey(candidate.incoming.path),
            scanPathKey(candidate.existing.path)
          ])
        ),
        collisionIdentityScopes = new Set(
          collisionCandidates.flatMap(candidate => {
            const identity =
              identityFromFilename(candidate.targetFilename) ||
              identityFromFilename(candidate.incoming.filename);
            if (!identity) return [];
            const organization = organizationFromFolderPath(candidate.targetPath, h.name, identity);
            return [identityOrganizationKey(identity.last, identity.first, organization)];
          })
        );
      scanResult.rejected = scanResult.rejected.filter(
        item => !item.path || !collisionReviewPaths.has(scanPathKey(item.path))
      );
      const rejectedKeys = new Set(
        scanResult.rejected.map(item => scanPathKey(item.path ?? item.filename))
      );
      for (const item of scanResult.evidence.filter(
        item =>
          insideOrganizationRework(item.path) && !collisionReviewPaths.has(scanPathKey(item.path))
      ))
        if (!rejectedKeys.has(scanPathKey(item.path))) {
          const folderOrganization = organizationFromFolderPath(
              item.path,
              h.name,
              identityFromFilename(item.filename)
            ),
            reason = evidenceFilenamePassesStorageGate(item.filename, folderOrganization, systemId)
              ? 'The corrected evidence keeps its REWORK marker because it could not be filed during this Sync.'
              : 'The corrected evidence keeps its REWORK marker because it does not pass the strict canonical filename gate.';
          scanResult.rejected.push({
            filename: item.filename,
            path: item.path,
            reason: `REWORK correction not filed: ${reason}`
          });
          rejectedKeys.add(scanPathKey(item.path));
        }
      const activeEvidence = scanResult.evidence.filter(
          item =>
            !insidePermanentSaarArchive(item.path) &&
            !insideOrganizationRework(item.path) &&
            !invalidZipPaths.has(scanPathKey(item.path)) &&
            !organizationFailurePaths.has(scanPathKey(item.path)) &&
            !normalizationCollisionPaths.has(item.path.replaceAll('\\', '/').toUpperCase()) &&
            evidenceFilenamePassesStorageGate(
              item.filename,
              organizationFromFolderPath(item.path, h.name, identityFromFilename(item.filename)),
              systemId
            )
        ),
        encryptedFilenameOverrideCount = activeEvidence.filter(item => item.encryptedPdf).length,
        files = activeEvidence.map(item => item.filename),
        evidenceByIdentity = indexEvidenceByIdentity(activeEvidence);
      const saarAccountGroups = new Map<
        string,
        {
          evidence: ScannedEvidence;
          filename: string;
          identity: { last: string; first: string };
          organization: string;
          role: 'General' | 'Privileged';
          privilegedTypes: string[];
        }[]
      >();
      for (const evidence of scanResult.evidence) {
        if (
          insideArchiveTree(evidence.path) ||
          insidePermanentSaarArchive(evidence.path) ||
          insideOrganizationRework(evidence.path) ||
          !filenameMatchesKind(evidence.filename, 'SAAR')
        )
          continue;
        const identity = identityFromFilename(evidence.filename),
          folderOrganization = organizationFromFolderPath(evidence.path, h.name, identity);
        if (
          !insidePermanentSaarArchive(evidence.path) &&
          !evidenceFilenamePassesStorageGate(evidence.filename, folderOrganization, systemId)
        )
          continue;
        const validation = validateNewUserSaarFilename(evidence.filename, {
          organization: folderOrganization,
          allowDisabled: true
        });
        if (!validation.valid) continue;
        const candidate = {
            evidence,
            filename: evidence.filename,
            ...validation,
            organization: folderOrganization || validation.organization
          },
          key = identityOrganizationKey(
            validation.identity.last,
            validation.identity.first,
            candidate.organization
          ),
          group = saarAccountGroups.get(key);
        if (group) group.push(candidate);
        else saarAccountGroups.set(key, [candidate]);
      }
      const saarAccountSelections = new Map<
          string,
          {
            evidence: ScannedEvidence;
            filename: string;
            identity: { last: string; first: string };
            organization: string;
            role: 'General' | 'Privileged';
            privilegedTypes: string[];
          }
        >(),
        saarAccountConflicts: IdentityConflict[] = [];
      for (const [key, group] of saarAccountGroups) {
        const organizations = new Set(group.map(item => item.organization.toUpperCase()));
        if (organizations.size > 1) {
          saarAccountConflicts.push({
            identity: key,
            detail:
              'SAAR history for this identity appears in more than one organization. Automatic disabled-account matching is blocked until an operator reconciles the identity.',
            files: group.map(item => item.evidence.path)
          });
          continue;
        }
        const state = newestSaarAccountState(group.map(item => item.filename)),
          selected =
            state &&
            group.find(
              item =>
                item.filename === state.filename &&
                disabledSaarFilename(item.filename) === state.disabled
            );
        if (selected) saarAccountSelections.set(key, selected);
      }
      const sourceIdentityCounts = new Map<string, number>(),
        sourceEmailCounts = new Map<string, number>();
      for (const user of sourceUsers) {
        const key = identityOrganizationKey(user.last, user.first, user.organization),
          email = user.email.trim().toUpperCase();
        sourceIdentityCounts.set(key, (sourceIdentityCounts.get(key) ?? 0) + 1);
        if (email) sourceEmailCounts.set(email, (sourceEmailCounts.get(email) ?? 0) + 1);
      }
      const disabledStatusUpdates: DisabledStatusUpdate[] = [],
        reactivationCandidates: ReactivationCandidate[] = [];
      sourceUsers = sourceUsers.map(user => {
        const key = identityOrganizationKey(user.last, user.first, user.organization),
          email = user.email.trim().toUpperCase(),
          selected = saarAccountSelections.get(key),
          state =
            selected &&
            newestSaarAccountState(saarAccountGroups.get(key)!.map(item => item.filename));
        if (
          sourceIdentityCounts.get(key) !== 1 ||
          (email && sourceEmailCounts.get(email) !== 1) ||
          !selected ||
          !shouldDisableUserFromSaarState(user.disabled, state)
        )
          return user;
        disabledStatusUpdates.push({
          userId: user.id,
          filename: selected.filename,
          userLabel: `${user.last}, ${user.first}`
        });
        const change: ChangeRecord = {
          timestamp: new Date().toISOString(),
          actor: currentActor(),
          action: 'Disable user from newest SAAR status',
          description: `The newest dated SAAR is marked DISABLED: ${selected.filename}`,
          rolesBefore: [...user.roles],
          rolesAfter: [...user.roles],
          files: [selected.filename]
        };
        return { ...user, disabled: true, changes: [...(user.changes ?? []), change] };
      });
      const existingIdentityGroups = new Map<string, UserRecord[]>(),
        sourceUsersById = new Map(sourceUsers.map(user => [user.id, user]));
      for (const user of sourceUsers) {
        const key = identityOrganizationKey(user.last, user.first, user.organization),
          group = existingIdentityGroups.get(key);
        if (group) group.push(user);
        else existingIdentityGroups.set(key, [user]);
      }
      const existingEmailGroups = new Map<string, UserRecord[]>();
      for (const user of sourceUsers) {
        const email = user.email.trim().toUpperCase();
        if (!email) continue;
        const group = existingEmailGroups.get(email);
        if (group) group.push(user);
        else existingEmailGroups.set(email, [user]);
      }
      const duplicateIdentityGroups = Array.from(existingIdentityGroups.entries()).filter(
          ([, group]) => group.length > 1
        ),
        duplicateEmailGroups = Array.from(existingEmailGroups.entries()).filter(
          ([, group]) => group.length > 1
        ),
        conflictingIdentityScopes = new Set([
          ...duplicateIdentityGroups.map(([key]) => key),
          ...duplicateEmailGroups.flatMap(([, group]) =>
            group.map(user => identityOrganizationKey(user.last, user.first, user.organization))
          )
        ]),
        identityConflicts: IdentityConflict[] = [
          ...saarAccountConflicts,
          ...duplicateIdentityGroups.map(([, group]) => ({
            identity: `${group[0].last}, ${group[0].first} · ${group[0].organization}`,
            detail: `${group.length} User Directory records share this Last Name, First Name, and Organization. Automatic evidence matching is blocked until the records are reconciled.`,
            files: group.map(
              user =>
                `${user.last}, ${user.first} · ${user.organization} · ${user.email} · ${user.disabled ? 'Disabled' : 'Active'}`
            )
          })),
          ...duplicateEmailGroups.map(([email, group]) => ({
            identity: email,
            detail:
              group.some(user => user.disabled) !== group.every(user => user.disabled)
                ? 'The same Official Email is assigned to both Active and Disabled User Directory records. Account status is mutually exclusive, and Sync will not change either record until an operator resolves the conflict.'
                : 'The same Official Email is assigned to multiple User Directory records. Official Email deconfliction blocked automatic matching.',
            files: group.map(
              user =>
                `${user.last}, ${user.first} · ${user.organization} · ${user.disabled ? 'Disabled' : 'Active'}`
            )
          }))
        ];
      const candidates: SyncCandidate[] = [];
      updateProcessing('Matching Existing User Records', 0, sourceUsers.length, undefined, 'users');
      for (const [userIndex, u] of sourceUsers.entries()) {
        throwIfSyncCancelled(controller.signal);
        if (conflictingIdentityScopes.has(identityOrganizationKey(u.last, u.first, u.organization)))
          continue;
        const possible = matchingEvidenceForUser(evidenceByIdentity, u, (item, user) =>
          organizationFromFolderPath(item.path, h.name, { last: user.last, first: user.first })
        );
        for (const kind of requiredKinds(u)) {
          if (u.disabled && kind === 'SAAR') continue;
          const match = newestMatch(possible, kind, item => item.filename, new Date(), systemId),
            current = newestArtifactFor(u, kind)?.filename ?? '',
            organization = match
              ? organizationFromFolderPath(match.path, h.name, { last: u.last, first: u.first })
              : undefined;
          if (
            match &&
            (match.filename !== current ||
              (organization &&
                organization.trim().toUpperCase() !== u.organization.trim().toUpperCase()))
          ) {
            const preview = {
              ...u,
              organization: organization ?? u.organization,
              artifacts: [
                ...u.artifacts.filter(a => canonicalArtifactKind(a.kind) !== kind),
                { kind, filename: match.filename }
              ]
            };
            candidates.push({
              id: `${u.id}:${kind}`,
              userId: u.id,
              kind,
              filename: match.filename,
              path: match.path,
              status: statusFor(preview, kind),
              organization
            });
          }
        }
        const processed = userIndex + 1;
        if (processed === sourceUsers.length || processed === 1 || processed % 25 === 0)
          updateProcessing(
            'Matching Existing User Records',
            processed,
            sourceUsers.length,
            `${candidates.length} potential artifact update${candidates.length === 1 ? '' : 's'} identified.`,
            'users'
          );
      }
      const existingByScope = new Map(
          Array.from(existingIdentityGroups.entries())
            .filter(([, group]) => group.length === 1)
            .map(([key, group]) => [key, group[0]])
        ),
        existingIdentityScopes = new Set(existingIdentityGroups.keys()),
        formMatchedSources = new Set<string>(),
        saarGroups = new Map<
          string,
          {
            evidence: ScannedEvidence;
            filename: string;
            identity: { last: string; first: string };
            organization: string;
            role: 'General' | 'Privileged';
            privilegedTypes: string[];
          }[]
        >(),
        newUserCorrections: { evidence: ScannedEvidence; reason: string }[] = [];
      for (const evidence of activeEvidence) {
        throwIfSyncCancelled(controller.signal);
        const filename = evidence.filename;
        if (!filenameMatchesKind(filename, 'SAAR')) continue;
        if (disabledSaarFilename(filename)) continue;
        const filenameIdentity = identityFromFilename(filename);
        const filenameFolderOrganization = organizationFromFolderPath(
          evidence.path,
          h.name,
          filenameIdentity
        );
        let validation = validateNewUserSaarFilename(filename, {
            organization: filenameFolderOrganization
          }),
          read = saarReads.get(evidence.id);
        if (
          !validation.valid &&
          canRecoverNewUserSaarFromForm(filename, { organization: filenameFolderOrganization })
        ) {
          read ??= await readSaarOnce(evidence, controller.signal, false);
          saarReads.set(evidence.id, read);
          validation = validateNewUserSaarFilename(filename, {
            identity: read.identity,
            organization: filenameFolderOrganization || read.organization,
            accountActionDate: saarAccountDate(read),
            allowDisabled: read.disabledBySigned === true
          });
        }
        if (!validation.valid) {
          newUserCorrections.push({ evidence, reason: read?.error ?? validation.reason });
          continue;
        }
        validation = {
          ...validation,
          organization:
            organizationFromFolderPath(evidence.path, h.name, validation.identity) ||
            validation.organization
        };
        if (saarReads.has(evidence.id)) formMatchedSources.add(filename);
        const key = identityOrganizationKey(
          validation.identity.last,
          validation.identity.first,
          validation.organization
        );
        if (conflictingIdentityScopes.has(key) || collisionIdentityScopes.has(key)) continue;
        const existing = existingByScope.get(key);
        if (existing) {
          read ??= await readSaarOnce(evidence, controller.signal, !existing.email.trim());
          saarReads.set(evidence.id, read);
          const current = newestArtifactFor(existing, 'SAAR')?.filename ?? '',
            organization = validation.organization,
            candidateId = `${existing.id}:SAAR`,
            detectedAccount = saarAccountMetadata(validation.role, validation.privilegedTypes),
            accountChanged = saarAccountMetadataChanged(
              existing,
              validation.role,
              validation.privilegedTypes
            );
          if (organization.toUpperCase() !== existing.organization.toUpperCase()) {
            identityConflicts.push({
              identity: key,
              detail: `The SAAR organization ${organization} conflicts with the User Directory organization ${existing.organization}. Automatic matching is blocked until an operator resolves the identity.`,
              files: [
                filename,
                `${existing.last}, ${existing.first} · ${existing.organization} · ${existing.email}`
              ]
            });
            continue;
          }
          if (existing.disabled && saarAccountSelections.get(key)?.filename !== filename) continue;
          const reactivation = existing.disabled
            ? reactivationSaarEligibility(existing, filename)
            : undefined;
          if (existing.disabled && !reactivation?.eligible) {
            identityConflicts.push({
              identity: key,
              detail: `An active SAAR matches a Disabled User Directory record, but reactivation was not proposed: ${reactivation?.reason ?? 'the account dates could not be compared'} The account remains Disabled.`,
              files: [
                filename,
                `${existing.last}, ${existing.first} · ${existing.organization} · ${existing.email} · Disabled`
              ]
            });
            continue;
          }
          let detectedEmail = '';
          if (!existing.email.trim()) {
            const proposedEmail = oneLine(read.email);
            if (validEmail(proposedEmail)) {
              const otherOwners = (
                existingEmailGroups.get(proposedEmail.toUpperCase()) ?? []
              ).filter(user => user.id !== existing.id);
              if (otherOwners.length)
                identityConflicts.push({
                  identity: proposedEmail,
                  detail:
                    'The SAAR Official Email belongs to another User Directory record. The SAAR can still be reviewed, but the email was not applied automatically.',
                  files: [
                    filename,
                    ...otherOwners.map(
                      user =>
                        `${user.last}, ${user.first} · ${user.organization} · ${user.disabled ? 'Disabled' : 'Active'}`
                    )
                  ]
                });
              else detectedEmail = proposedEmail;
            }
          }
          const emailForTags = detectedEmail || existing.email,
            detectedAffiliations = read.designation
              ? withSaarDesignationAffiliation(existing.affiliatedOrganizations, read.designation)
              : derivedAffiliatedOrganizations({ ...existing, email: emailForTags }),
            affiliationsChanged =
              detectedAffiliations.join('\0') !== existing.affiliatedOrganizations.join('\0');
          if (filename !== current || detectedEmail || accountChanged || affiliationsChanged) {
            const preview = {
              ...existing,
              roles: detectedAccount.roles,
              privilegedTypes: detectedAccount.privilegedTypes,
              artifacts: [
                ...existing.artifacts.filter(a => canonicalArtifactKind(a.kind) !== 'SAAR'),
                { kind: 'SAAR', filename }
              ]
            };
            if (!candidates.some(candidate => candidate.id === candidateId))
              candidates.push({
                id: candidateId,
                userId: existing.id,
                kind: 'SAAR',
                filename,
                path: evidence.path,
                status: statusFor(preview, 'SAAR'),
                organization,
                roles: detectedAccount.roles,
                privilegedTypes: detectedAccount.privilegedTypes,
                affiliatedOrganizations: detectedAffiliations,
                extractionProvenance: saarExtractionProvenance(read, filename, organization),
                ...(detectedEmail ? { email: detectedEmail } : {})
              });
          }
          if (
            existing.disabled &&
            reactivation?.eligible &&
            reactivation.activeDate &&
            reactivation.disabledDate
          )
            reactivationCandidates.push({
              userId: existing.id,
              candidateId,
              filename,
              userLabel: `${existing.last}, ${existing.first}`,
              activeDate: reactivation.activeDate.toISOString().slice(0, 10),
              disabledDate: reactivation.disabledDate.toISOString().slice(0, 10)
            });
          continue;
        }
        const group = saarGroups.get(key),
          item = { evidence, filename, ...validation };
        if (group) group.push(item);
        else saarGroups.set(key, [item]);
      }
      const newUsers: SyncNewUser[] = [];
      updateProcessing('Validating New-User SAARs', 0, saarGroups.size, undefined, 'SAARs');
      let groupIndex = 0;
      for (const [key, saarFiles] of saarGroups) {
        throwIfSyncCancelled(controller.signal);
        groupIndex++;
        updateProcessing(
          'Validating New-User SAARs',
          groupIndex,
          saarGroups.size,
          `${newUsers.length} proposed new user${newUsers.length === 1 ? '' : 's'} passed validation.`,
          'SAARs'
        );
        if (existingIdentityScopes.has(key) || collisionIdentityScopes.has(key)) continue;
        if (
          newestSaarAccountState(saarAccountGroups.get(key)?.map(item => item.filename) ?? [])
            ?.disabled
        )
          continue;
        const organizations = new Set(saarFiles.map(item => item.organization.toUpperCase())),
          roles = new Set(
            saarFiles.map(
              item =>
                `${item.role}:${item.privilegedTypes
                  .map(type => type.toUpperCase())
                  .sort()
                  .join(',')}`
            )
          );
        if (organizations.size > 1 || roles.size > 1) {
          identityConflicts.push({
            identity: key,
            detail:
              'Multiple new-user SAAR files contain conflicting organizations, roles, or privileged types. No user record was proposed.',
            files: saarFiles.map(item => item.filename)
          });
          continue;
        }
        const selected = newestMatch(saarFiles, 'SAAR', item => item.filename);
        if (!selected) continue;
        const source = selected.filename,
          cachedEmailResult = saarReads.get(selected.evidence.id),
          emailResult =
            cachedEmailResult?.email || cachedEmailResult?.emailRecoveryAttempted
              ? cachedEmailResult
              : await readSaarOnce(selected.evidence, controller.signal, true);
        saarReads.set(selected.evidence.id, emailResult);
        const emailAdmission = saarEmailAdmission(emailResult);
        if (!emailAdmission.allowed) {
          newUserCorrections.push({ evidence: selected.evidence, reason: emailAdmission.reason });
          continue;
        }
        const officialEmail = emailAdmission.email.toUpperCase(),
          emailMatches = officialEmail ? (existingEmailGroups.get(officialEmail) ?? []) : [];
        if (emailMatches.length) {
          const statusConflict = emailMatches.some(user => user.disabled),
            identityConflict = emailMatches.some(
              user => identityOrganizationKey(user.last, user.first, user.organization) !== key
            );
          identityConflicts.push({
            identity: emailAdmission.email,
            detail: statusConflict
              ? 'This SAAR Official Email belongs to a Disabled User Directory record. Sync will not create an Active record or re-enable the disabled account automatically.'
              : identityConflict
                ? 'This SAAR Official Email belongs to a different User Directory identity. Official Email deconfliction blocked automatic user creation.'
                : 'This SAAR Official Email already belongs to a User Directory record. Automatic duplicate creation was blocked.',
            files: [
              selected.filename,
              ...emailMatches.map(
                user =>
                  `${user.last}, ${user.first} · ${user.organization} · ${user.disabled ? 'Disabled' : 'Active'}`
              )
            ]
          });
          continue;
        }
        const formAffiliations = normalizeAffiliatedOrganizations([
            emailResult.organization ?? ''
          ]).filter(value => value.toUpperCase() !== selected.organization.toUpperCase()),
          detectedAffiliations = emailResult.designation
            ? withSaarDesignationAffiliation(formAffiliations, emailResult.designation)
            : derivedAffiliatedOrganizations({
                organization: selected.organization,
                email: emailAdmission.email,
                affiliatedOrganizations: formAffiliations
              }),
          record: UserRecord = {
            id: uid(),
            systemId: sourceSystem.id,
            organization: selected.organization,
            affiliatedOrganizations: detectedAffiliations,
            last: selected.identity.last,
            first: selected.identity.first,
            middle: emailResult.identity?.middle ?? '',
            email: emailAdmission.email,
            disabled: false,
            roles: [selected.role],
            privilegedUsernames: [],
            privilegedTypes: normalizePrivilegedTypes(selected.privilegedTypes),
            artifacts: [],
            extractionProvenance: saarExtractionProvenance(
              emailResult,
              selected.filename,
              selected.organization
            )
          };
        record.artifacts = proposedNewUserArtifacts(
          files,
          record,
          requiredKinds(record),
          source
        ).map(artifact => {
          const matches = activeEvidence.filter(
            item =>
              item.filename.toUpperCase() === artifact.filename.toUpperCase() &&
              organizationFromFolderPath(
                item.path,
                h.name,
                identityFromFilename(item.filename)
              ).toUpperCase() === record.organization.toUpperCase()
          );
          return matches.length === 1 ? { ...artifact, path: matches[0].path } : artifact;
        });
        newUsers.push({
          id: record.id,
          record,
          source,
          emailRequired: !emailAdmission.missingOfficialEmail,
          missingOfficialEmail: emailAdmission.missingOfficialEmail,
          encryptedFilenameOverride: !!emailResult.encryptedFilenameOverride
        });
        updateProcessing(
          'Validating New-User SAARs',
          groupIndex,
          saarGroups.size,
          `${newUsers.length} proposed new user${newUsers.length === 1 ? '' : 's'} passed validation.`,
          'SAARs'
        );
      }
      for (const [key, selected] of saarAccountSelections) {
        const state = newestSaarAccountState(
          saarAccountGroups.get(key)!.map(item => item.filename)
        );
        if (
          !state?.disabled ||
          existingIdentityScopes.has(key) ||
          collisionIdentityScopes.has(key) ||
          newUsers.some(
            item =>
              identityOrganizationKey(
                item.record.last,
                item.record.first,
                item.record.organization
              ) === key
          )
        )
          continue;
        const record: UserRecord = {
          id: uid(),
          systemId: sourceSystem.id,
          organization: selected.organization,
          affiliatedOrganizations: [],
          last: selected.identity.last,
          first: selected.identity.first,
          middle: '',
          email: '',
          disabled: true,
          roles: [selected.role],
          privilegedUsernames: [],
          privilegedTypes: normalizePrivilegedTypes(selected.privilegedTypes),
          artifacts: [{ kind: 'SAAR', filename: selected.filename, path: selected.evidence.path }],
          extractionProvenance: filenameExtractionProvenance(
            selected.filename,
            'Historical disabled account identity parsed from the canonical SAAR filename.',
            'Account type parsed from the canonical SAAR filename.'
          ),
          changes: [
            {
              timestamp: new Date().toISOString(),
              actor: currentActor(),
              action: 'Create disabled historical user from newest SAAR status',
              description: `The newest dated SAAR is marked DISABLED: ${selected.filename}`,
              rolesBefore: [],
              rolesAfter: [selected.role],
              files: [selected.filename]
            }
          ],
          exceptions: []
        };
        newUsers.push({
          id: record.id,
          record,
          source: `Disabled SAAR history: ${selected.filename}`,
          emailRequired: false
        });
      }
      const proposedNewUserScopes = new Set(
          newUsers.map(item =>
            identityOrganizationKey(item.record.last, item.record.first, item.record.organization)
          )
        ),
        supportingGroups = new Map<
          string,
          {
            identity: { last: string; first: string };
            organization: string;
            items: ScannedEvidence[];
          }[]
        >(),
        scanDate = new Date();
      for (const item of activeEvidence) {
        if (
          !sameYearSupportingEvidenceEligible(
            item.filename,
            scanDate,
            complianceTimeZoneFor(sourceSystem.id)
          )
        )
          continue;
        const identity = identityFromFilename(item.filename),
          kind = syncKinds.find(
            candidate =>
              candidate !== 'SAAR' && filenameMatchesKind(item.filename, candidate, systemId)
          );
        if (!identity || !kind) continue;
        const organization = organizationFromFolderPath(item.path, h.name, identity),
          key = identityOrganizationKey(identity.last, identity.first, organization);
        if (
          existingIdentityScopes.has(key) ||
          proposedNewUserScopes.has(key) ||
          collisionIdentityScopes.has(key)
        )
          continue;
        const groups = supportingGroups.get(key) ?? [],
          matching = groups.find(
            group => group.organization.toUpperCase() === organization.toUpperCase()
          );
        if (matching) matching.items.push(item);
        else groups.push({ identity, organization, items: [item] });
        supportingGroups.set(key, groups);
      }
      for (const [key, groups] of supportingGroups) {
        if (groups.length !== 1) {
          identityConflicts.push({
            identity: key,
            detail:
              'Supporting evidence for this new user appears in more than one organization folder. No user record was proposed.',
            files: groups.flatMap(group => group.items.map(item => item.path))
          });
          continue;
        }
        const group = groups[0],
          kinds = syncKinds.filter(
            kind =>
              kind !== 'SAAR' &&
              group.items.some(item => filenameMatchesKind(item.filename, kind, systemId))
          ),
          privileged =
            kinds.some(kind =>
              ['8140 Cert Memo', 'Privileged User Training Cert', 'DTA Training'].includes(kind)
            ) ||
            group.items.some(
              item => fileTokens(item.filename).has('PRIV') || fileTokens(item.filename).has('DTA')
            ),
          privilegedTypes = group.items.some(item => fileTokens(item.filename).has('DTA'))
            ? ['DTA']
            : [],
          record: UserRecord = {
            id: uid(),
            systemId: sourceSystem.id,
            organization: group.organization,
            affiliatedOrganizations: [],
            last: group.identity.last,
            first: group.identity.first,
            middle: '',
            email: '',
            disabled: false,
            roles: [privileged ? 'Privileged' : 'General'],
            privilegedUsernames: [],
            privilegedTypes,
            artifacts: [],
            extractionProvenance: filenameExtractionProvenance(group.items[0]?.filename ?? ''),
            changes: [],
            exceptions: []
          };
        record.artifacts = kinds.flatMap(kind => {
          const newest = newestMatch(
            group.items,
            kind,
            item => item.filename,
            new Date(),
            systemId
          );
          return newest ? [{ kind, filename: newest.filename, path: newest.path }] : [];
        });
        newUsers.push({
          id: record.id,
          record,
          source: `Supporting evidence: ${record.artifacts.map(artifact => artifact.filename).join('; ')}`,
          emailRequired: false
        });
      }
      for (const item of newUsers) {
        const possibleMatches = possibleExistingUserMatches(item.record, sourceUsers);
        if (possibleMatches.length) item.possibleMatches = possibleMatches;
      }
      const correctionFilenames = new Set(newUserCorrections.map(item => item.evidence.filename)),
        evidenceFiles = files.filter(filename => looksLikeEvidenceFilename(filename, systemId)),
        knownUsers = [...sourceUsers, ...newUsers.map(item => item.record)],
        unmatched = evidenceFiles.filter(
          filename =>
            !filenameMatchesKind(filename, 'SAAR') &&
            !correctionFilenames.has(filename) &&
            !formMatchedSources.has(filename) &&
            !knownUsers.some(u => filenameIdentityMatches(filename, u))
        ),
        duplicateCandidates = duplicateArchiveCandidates(
          sourceUsers.filter(
            user =>
              !conflictingIdentityScopes.has(
                identityOrganizationKey(user.last, user.first, user.organization)
              )
          ),
          activeEvidence,
          candidates,
          h.name
        ),
        incompleteActivePdfCorrections = scanResult.evidence
          .filter(
            item =>
              !insidePermanentSaarArchive(item.path) &&
              !insideOrganizationRework(item.path) &&
              !normalizationCollisionPaths.has(scanPathKey(item.path)) &&
              pdfFilenameNeedsRework(
                item.filename,
                organizationFromFolderPath(item.path, h.name, identityFromFilename(item.filename)),
                systemId
              )
          )
          .map(item => {
            const kind = allEvidenceKinds().find(candidate =>
              filenameMatchesKind(item.filename, candidate, systemId)
            );
            return {
              id: `rework:${item.id}`,
              filename: item.filename,
              path: item.path,
              reason: kind
                ? `Recognized as ${kind}, but the filename failed the strict canonical Last_First_(ORG)_Artifact_DDMMMYYYY storage gate.`
                : 'Unidentified PDF: no supported artifact type could be determined from the filename.',
              ref: item.ref
            } as ReworkCandidate;
          });
      const correctionSources: ReworkCandidate[] = [
          ...invalidZipCorrections,
          ...newUserCorrections
            .filter(item => !insideOrganizationRework(item.evidence.path))
            .map(item => ({
              id: `rework:${item.evidence.id}`,
              filename: item.evidence.filename,
              path: item.evidence.path,
              reason: item.reason,
              ref: item.evidence.ref
            })),
          ...incompleteActivePdfCorrections,
          ...scanResult.rejected
            .filter(
              item =>
                item.filename.toLowerCase().endsWith('.pdf') &&
                !!item.path &&
                !insideOrganizationRework(item.path!) &&
                !!item.ref
            )
            .map(item => ({
              id: `rework:${item.path}`,
              filename: item.filename,
              path: item.path!,
              reason: item.reason,
              ref: item.ref!
            }))
        ],
        archiveCandidates = distinctByPath(duplicateCandidates),
        reworkCandidates = distinctByPath(correctionSources),
        excludedCleanupPaths = [
          ...archiveCandidates.map(candidate => candidate.path),
          ...reworkCandidates.map(candidate => candidate.path),
          ...collisionCandidates.flatMap(candidate => [
            candidate.incoming.path,
            candidate.existing.path
          ])
        ];
      throwIfSyncCancelled(controller.signal);
      const zipCandidates =
        forceFull || legacyImport
          ? []
          : selectLoosePdfCleanupCandidates(
              activeEvidence,
              knownUsers.filter(
                user =>
                  !conflictingIdentityScopes.has(
                    identityOrganizationKey(user.last, user.first, user.organization)
                  )
              ),
              (item, user) =>
                filenameIdentityMatches(item.filename, user) &&
                requiredKinds(user).some(kind =>
                  filenameMatchesKind(item.filename, kind, systemId)
                ),
              excludedCleanupPaths,
              item => insideActiveOrganizationFolder(item.path, h.name)
            ).map(item => ({
              id: `zip:${item.id}`,
              filename: item.filename,
              path: item.path,
              ref: item.ref
            }));
      const duplicateReviewKeys = new Set<string>();
      for (const candidate of archiveCandidates) {
        const user = sourceUsersById.get(candidate.userId);
        if (user) duplicateReviewKeys.add(identityKey(user.last, user.first));
      }
      const duplicateHashTargets = activeEvidence.filter(item => {
        const identity = identityFromFilename(item.filename);
        return identity && duplicateReviewKeys.has(identityKey(identity.last, identity.first));
      });
      const hashedEvidence: { filename: string; path: string; sha256: string }[] = [];
      if (duplicateHashTargets.length) {
        const hashResults = await mapWithConcurrency(
          duplicateHashTargets,
          4,
          async item => {
            try {
              return { item, sha256: await hashPdfOnce(item, controller.signal) };
            } catch (error) {
              throwIfSyncCancelled(controller.signal);
              return {
                item,
                error: errorDetail(error, 'Duplicate-content hashing could not read this file.')
              };
            }
          },
          {
            signal: controller.signal,
            onCompleted: (completed, total, index) =>
              updateProcessing(
                'Checking Duplicate PDF Content',
                completed,
                total,
                `Completed ${completed} of ${total}: ${duplicateHashTargets[index].filename}`,
                'files'
              )
          }
        );
        for (const result of hashResults)
          if ('sha256' in result)
            hashedEvidence.push({
              filename: result.item.filename,
              path: result.item.path,
              sha256: result.sha256!
            });
          else
            normalizationAudits.push(
              errorAuditAction(
                `Duplicate-content hashing skipped ${result.item.path}.`,
                result.error ?? 'The file could not be hashed.'
              )
            );
      }
      const contentDuplicates = duplicateContentGroups(hashedEvidence),
        externalSharedAdditions = activeEvidence.filter(item => item.externalSharedAddition),
        nextSystems = [...baseSystems.filter(s => s.id !== sourceSystem.id), sourceSystem],
        nextUsers = [...baseUsers.filter(u => u.systemId !== sourceSystem.id), ...sourceUsers],
        review = {
          baseSaveGeneration: saveGenerations.current(sourceSystem.id),
          systemId: sourceSystem.id,
          handle: h,
          mode: syncMode,
          fullRescan: forceFull,
          organization,
          syncRunIds: Array.from(new Set(syncRunIds)),
          scanned: scanResult.scanned,
          unchanged: scanResult.unchanged,
          validated: scanResult.validated,
          ignored: scanResult.ignored,
          scanDurationMs,
          systems: nextSystems,
          users: nextUsers,
          evidence: activeEvidence,
          externalSharedAdditions,
          candidates,
          archiveCandidates,
          zipCandidates,
          reworkCandidates,
          collisionCandidates,
          newUsers,
          disabledStatusUpdates,
          reactivationCandidates,
          unmatched,
          rejected: scanResult.rejected,
          contentDuplicates,
          identityConflicts,
          completedSaars: completedSaarsInScan(
            activeEvidence,
            item => syncDigests.current.find(item),
            item =>
              organizationFromFolderPath(item.path, h.name, identityFromFilename(item.filename))
          )
        },
        retentionSummary = retention.moved.length
          ? ` Archive preflight moved ${retention.moved.length} administrative or misplaced file${retention.moved.length === 1 ? '' : 's'} without using age as a compliance-removal gate.`
          : '',
        retentionModeSummary =
          retention.dailyFullSweep === false
            ? ` Daily Archive preflight already completed; ${retention.unchangedSkipped ?? 0} unchanged preflight file${retention.unchangedSkipped === 1 ? ' was' : 's were'} skipped.`
            : ' Daily Archive preflight completed.',
        preservedCount = retention.preserved?.length ?? 0,
        preservationSummary = preservedCount
          ? ` Preserved ${preservedCount} operator-marked Incomplete file${preservedCount === 1 ? '' : 's'} for manual review; no file was automatically deleted.`
          : '',
        reworkSummary = legacyImport
          ? ` ${reworkValidatedPaths.size} REWORK file${reworkValidatedPaths.size === 1 ? ' was' : 's were'} fully revalidated.`
          : ' Unchanged REWORK files used the validated Sync index.',
        promotionSummary = promotedRework
          ? ` ${promotedRework} corrected Rework file${promotedRework === 1 ? ' was' : 's were'} normalized when needed, promoted, rediscovered, and included in database matching.`
          : '',
        encryptedSummary = encryptedFilenameOverrideCount
          ? ` ${encryptedFilenameOverrideCount} encrypted PDF${encryptedFilenameOverrideCount === 1 ? ' was' : 's were'} accepted by the complete filename gate; contents were not verified.`
          : '',
        externalSummary = externalSharedAdditions.length
          ? ` Warning: ${externalSharedAdditions.length} file${externalSharedAdditions.length === 1 ? ' was' : 's were'} found on the shared drive without a matching A.U.D.I.T. publication receipt.`
          : '',
        scanSummary = `${modeLabel}: ${scanResult.scanned} discovered in ${scopeLabel} in ${(scanDurationMs / 1000).toFixed(1)} seconds; ${scanResult.unchanged} unchanged evidence file${scanResult.unchanged === 1 ? '' : 's'} skipped; ${scanResult.validated} new or changed evidence file${scanResult.validated === 1 ? '' : 's'} fully validated; ${scanResult.ignored} non-evidence file${scanResult.ignored === 1 ? '' : 's'} ignored.${retentionModeSummary}${reworkSummary}${retentionSummary}${preservationSummary}${promotionSummary}${encryptedSummary} ${externalSummary}`;
      const hasReviewItems = !!(
        candidates.length ||
        archiveCandidates.length ||
        zipCandidates.length ||
        reworkCandidates.length ||
        collisionCandidates.length ||
        newUsers.length ||
        disabledStatusUpdates.length ||
        reactivationCandidates.length ||
        unmatched.length ||
        scanResult.rejected.length ||
        contentDuplicates.length ||
        identityConflicts.length ||
        externalSharedAdditions.length
      );
      updateHealth(sourceSystem.id, { lastSync: new Date().toISOString() });
      if (hasReviewItems) {
        pendingSyncBySystem.current.set(sourceSystem.id, review);
        setPendingSync(review);
        rememberSyncReview(sourceSystem.id, review, baseSystems, baseUsers);
        setSyncText('Sync');
        setModal('sync-review');
        const cleanUpCount =
          archiveCandidates.length +
          zipCandidates.length +
          reworkCandidates.length +
          collisionCandidates.length;
        finishProcessing(
          collisionCandidates.length ? 'Scan Complete With Review Items' : 'Scan Complete',
          scanResult.scanned,
          scanResult.scanned,
          `${scanSummary} ${candidates.length} update${candidates.length === 1 ? '' : 's'}, ${newUsers.length} new user${newUsers.length === 1 ? '' : 's'}, and ${cleanUpCount} clean-up action${cleanUpCount === 1 ? '' : 's'} are ready for review${collisionCandidates.length ? `; ${collisionCandidates.length} safe filename collision${collisionCandidates.length === 1 ? ' requires' : 's require'} an operator decision` : ''}.`,
          'files'
        );
      } else {
        pendingSyncBySystem.current.delete(sourceSystem.id);
        setPendingSync(null);
        setSelected(sourceSystem.id);
        // No changes: leave the database, its checksum, and its backups untouched (field order alone is not a change).
        const recordsChanged =
          (await recordsFingerprint(
            nextSystems,
            nextUsers,
            recognitionAliases,
            sourceSystem.id,
            sha256Hex
          )) !==
          (await recordsFingerprint(
            baseSystems,
            baseUsers,
            recognitionAliases,
            sourceSystem.id,
            sha256Hex
          ));
        if (recordsChanged) {
          setSystems(nextSystems);
          setUsers(nextUsers);
          await writeSystemManifest(h, sourceSystem.id, nextSystems, nextUsers);
        }
        await commitSyncRuns(h, Array.from(new Set(syncRunIds)));
        warnAuditFailure(
          await appendAudit(
            `${modeLabel.toUpperCase()}${forceFull ? ' FULL RESCAN' : ''}: scope ${scopeLabel}; no new evidence matches; ${recordsChanged ? 'database saved with refreshed evidence details' : 'no record changes, database and backups not rewritten'}; scanned ${scanResult.scanned} files in ${scanDurationMs} milliseconds; skipped ${scanResult.unchanged} unchanged; validated ${scanResult.validated} new or changed`,
            sourceSystem.id
          )
        );
        setSyncText('No Updates');
        setTimeout(() => setSyncText('Sync'), 2200);
        finishProcessing(
          'Scan Complete',
          scanResult.scanned,
          scanResult.scanned,
          `${scanSummary} No new users, evidence updates, or clean-up actions were found.`,
          'files'
        );
      }
    } catch (error) {
      if (isSyncCancellation(error)) {
        setSyncText('Sync Stopped');
        setProcessing(current =>
          current
            ? {
                ...current,
                phase: 'Sync Stopped by Operator',
                state: 'complete',
                detail: 'No scan results or database updates were applied after cancellation.'
              }
            : {
                title: 'System Sync',
                phase: 'Sync Stopped by Operator',
                processed: 0,
                unit: 'files',
                state: 'complete'
              }
        );
        setTimeout(() => setSyncText('Sync'), 2200);
      } else if (error instanceof SessionLeaseLostError) {
        setSessionState('blocked');
        setSessionMessage(`${error.message} Reconnect, then restart Sync.`);
        const reported = await showOperationalError(
          'Sync paused after the editor session changed; the database was not replaced.',
          error,
          systemId,
          { audit: false, fallback: 'The editor session changed during Sync.' }
        );
        updateHealth(systemId, { status: 'error', message: reported.detail });
        setSyncText('Sync Paused');
        failProcessing('Sync Paused — Reconnect Required', reported.message);
      } else {
        const reported = await showOperationalError(
          'Sync failed; the existing system database was not replaced.',
          error,
          systemId
        );
        updateHealth(systemId, { status: 'error', message: reported.detail });
        setSyncText('Sync Failed');
        failProcessing('Sync Failed', reported.message);
      }
    } finally {
      if (isPortableRoot(h))
        await portableRequest(h, 'sync-cache-clear', { method: 'POST' }).catch(() => undefined);
      finishLauncherOperation?.();
      syncInProgress.current = false;
      lastActivity.current = Date.now();
      if (syncAbort.current === controller) syncAbort.current = null;
      setSyncRunning(false);
    }
  }

  async function applyVerifiedSync(
    candidateIds: string[],
    reactivationUserIds: string[],
    discoveredUsers: SyncNewUser[],
    archiveIds: string[],
    zipIds: string[],
    reworkIds: string[],
    collisionResolutions: CollisionResolution[]
  ) {
    if (!pendingSync) return;
    if (!syncReviewIsCurrent(pendingSync, saveGenerations.current(pendingSync.systemId))) {
      pendingSyncBySystem.current.delete(pendingSync.systemId);
      setPendingSync(null);
      rememberSyncReview(pendingSync.systemId, null);
      setModal(null);
      notify(staleSyncReviewMessage, 'warning', staleSyncReviewTitle);
      return;
    }
    const matchedDiscoveries = discoveredUsers.filter(item => !!item.matchToUserId),
      newDiscoveries = discoveredUsers.filter(item => !item.matchToUserId),
      approved = new Set(candidateIds),
      approvedReactivations = new Set(reactivationUserIds),
      selectedArchiveIds = new Set(archiveIds),
      automaticZipIds = automaticDatabaseCompressionCandidateIds(
        pendingSync.zipCandidates,
        pendingSync.candidates,
        approved,
        newDiscoveries.map(item => item.record)
      ),
      selectedZipIds = new Set([...zipIds, ...automaticZipIds]),
      selectedReworkIds = new Set(reworkIds),
      collisionChoices = new Map(collisionResolutions.map(item => [item.id, item.keep])),
      selectedCollisions = pendingSync.collisionCandidates.filter(candidate =>
        collisionChoices.has(candidate.id)
      ),
      selectedArchives = distinctByPath(
        pendingSync.archiveCandidates.filter(candidate => selectedArchiveIds.has(candidate.id))
      ),
      selectedZips = distinctByPath(
        pendingSync.zipCandidates.filter(candidate => selectedZipIds.has(candidate.id))
      ),
      selectedRework = distinctByPath(
        pendingSync.reworkCandidates.filter(candidate => selectedReworkIds.has(candidate.id))
      );
    for (const userId of approvedReactivations) {
      const candidate = pendingSync.reactivationCandidates.find(item => item.userId === userId);
      if (!candidate || !approved.has(candidate.candidateId)) {
        notify(
          'A reactivation requires approval of its newer active SAAR. Review the reactivation item and try again.',
          'warning'
        );
        return;
      }
    }
    if (
      selectedArchives.some(
        candidate => candidate.requiresCandidateId && !approved.has(candidate.requiresCandidateId)
      )
    ) {
      notify(
        'Approve the newer current file before moving its older duplicates to the organization Archive folder.',
        'warning'
      );
      return;
    }
    const byUser = new Map<string, SyncCandidate[]>();
    for (const candidate of pendingSync.candidates)
      if (approved.has(candidate.id)) {
        const list = byUser.get(candidate.userId);
        if (list) list.push(candidate);
        else byUser.set(candidate.userId, [candidate]);
      }
    for (const [userId, matches] of byUser) {
      const organizations = new Set(
        matches.map(match => match.organization).filter((value): value is string => !!value)
      );
      if (organizations.size > 1) {
        const user = pendingSync.users.find(item => item.id === userId);
        notify(
          `Conflicting organization tags were selected for ${user?.last}, ${user?.first}. Deselect the incorrect filename before applying.`,
          'warning',
          'Conflicting Organizations'
        );
        return;
      }
    }
    const requestedActionCount =
        approved.size +
        approvedReactivations.size +
        discoveredUsers.length +
        pendingSync.disabledStatusUpdates.length +
        selectedCollisions.length +
        selectedRework.length +
        selectedZips.length +
        selectedArchives.length,
      actionTotal =
        matchedDiscoveries.length +
        selectedCollisions.length +
        selectedRework.length +
        selectedZips.length +
        selectedArchives.length +
        1;
    let processedActions = 0;
    syncInProgress.current = true;
    lastActivity.current = Date.now();
    setSyncRunning(true);
    let finishLauncherOperation: (() => void) | undefined;
    startProcessing('Apply Verified Sync', 'Preparing Selected Actions', actionTotal, 'actions');
    try {
      finishLauncherOperation = await startLauncherProtectedOperation();
      const matchedResult = await applyConfirmedUserMatches({
          items: matchedDiscoveries,
          users: pendingSync.users,
          emailAccepted: validEmail,
          relabel: (previous, next) => relabelUserArtifacts(pendingSync.handle, previous, next),
          onProgress: (item, target) => {
            processedActions++;
            updateProcessing(
              'Matching Users',
              processedActions,
              actionTotal,
              target
                ? `Matched User Profile: ${target.last}, ${target.first} · ${target.organization} · ${target.email || 'Official Email Missing'}`
                : item.source,
              'identities'
            );
          }
        }),
        matchedDiscoveryFailures = matchedResult.failures,
        matchedDiscoveryRemaining = matchedResult.remaining,
        matchedEvidenceMoves = matchedResult.moves;
      for (const candidate of matchedResult.candidates) {
        const matches = byUser.get(candidate.userId);
        if (matches) matches.push(candidate);
        else byUser.set(candidate.userId, [candidate]);
      }
      for (const [userId, matches] of byUser) {
        const organizations = new Set(
          matches.map(match => match.organization).filter((value): value is string => !!value)
        );
        if (organizations.size > 1) {
          const user = pendingSync.users.find(item => item.id === userId);
          throw new Error(
            `Conflicting organization tags were selected for ${user?.last}, ${user?.first}. Deselect the incorrect filename before applying.`
          );
        }
      }
      const collisionResolvedIds = new Set<string>(),
        collisionFailures: string[] = [],
        collisionAudits: string[] = [],
        collisionWinners = new Map<
          string,
          { kind: string; filename: string; path: string; incoming: boolean }
        >(),
        collisionEvidenceResults = new Map<string, { filename: string; path: string }>();
      for (const candidate of selectedCollisions) {
        const keep = collisionChoices.get(candidate.id)!;
        try {
          const result = await withStorageMutationTimeout(
            `Resolving collision for ${candidate.incoming.filename}`,
            () => resolveEvidenceCollision(pendingSync.handle, candidate, keep)
          );
          collisionResolvedIds.add(candidate.id);
          collisionEvidenceResults.set(candidate.id, {
            filename: result.winnerFilename,
            path: result.winnerPath
          });
          if (candidate.userId)
            collisionWinners.set(`${candidate.userId}:${candidate.kind}`, {
              kind: candidate.kind,
              filename: result.winnerFilename,
              path: result.winnerPath,
              incoming: keep === 'incoming'
            });
          collisionAudits.push(
            `RESOLVE EVIDENCE COLLISION: ${candidate.classification}; ${candidate.incoming.path} and ${candidate.existing.path}; operator kept ${keep === 'incoming' ? 'incoming' : 'already organized'} file ${result.winnerPath}; other copy archived to ${result.archived}; incoming PDF SHA-256 ${candidate.incomingSha256 ?? 'unavailable'}; organized PDF SHA-256 ${candidate.existingSha256 ?? 'unavailable'}`
          );
          if (result.followUpError)
            collisionFailures.push(`${candidate.incoming.filename}: ${result.followUpError}`);
        } catch (error) {
          if (error instanceof SessionLeaseLostError) throw error;
          const reported = await reportOperationalError(
            `Collision cleanup could not resolve ${candidate.incoming.filename}.`,
            error,
            pendingSync.systemId,
            { fallback: 'Both collision files remain preserved for review.' }
          );
          collisionFailures.push(`${candidate.incoming.filename}: ${reported.detail}`);
        } finally {
          processedActions++;
          updateProcessing(
            'Resolving File Collisions',
            processedActions,
            actionTotal,
            candidate.incoming.filename
          );
        }
      }
      if (collisionAudits.length)
        warnAuditFailure(await appendAudits(collisionAudits, pendingSync.systemId));
      const reworked: string[] = [],
        reworkedIds = new Set<string>(),
        reworkFailures: string[] = [];
      await runEvidenceMoveBatches(
        selectedRework,
        batch =>
          withStorageBatchTimeout(
            `Marking ${batch.length} file${batch.length === 1 ? '' : 's'} REWORK`,
            signal => reworkEvidenceBatch(pendingSync.handle, batch, signal)
          ),
        async (candidate, outcome) => {
          try {
            if (!outcome.ok) throw outcome.error;
            reworked.push(outcome.value);
            reworkedIds.add(candidate.id);
          } catch (error) {
            if (error instanceof SessionLeaseLostError) throw error;
            const reported = await reportOperationalError(
              `Sync cleanup could not mark ${candidate.filename} REWORK.`,
              error,
              pendingSync.systemId,
              { fallback: 'Marking the file REWORK failed.' }
            );
            reworkFailures.push(`${candidate.filename}: ${reported.detail}`);
          } finally {
            processedActions++;
            updateProcessing(
              'Marking Correction Files REWORK',
              processedActions,
              actionTotal,
              candidate.filename
            );
          }
        }
      );
      const compressed: string[] = [],
        compressedIds = new Set<string>(),
        compressionFailures: string[] = [],
        compressionNames = new Map<string, string>(),
        compressionResults = new Map<string, { filename: string; path: string }>();
      await runEvidenceMoveBatches(
        selectedZips,
        batch =>
          withStorageBatchTimeout(
            `Compressing ${batch.length} PDF${batch.length === 1 ? '' : 's'}`,
            signal => compressEvidenceBatch(pendingSync.handle, batch, signal)
          ),
        async (candidate, outcome) => {
          try {
            if (!outcome.ok) throw outcome.error;
            const path = outcome.value,
              filename = path.split('/').pop() ?? `${candidate.filename}.zip`;
            compressed.push(path);
            compressedIds.add(candidate.id);
            compressionNames.set(candidate.filename, filename);
            compressionResults.set(scanPathKey(candidate.path), { filename, path });
          } catch (error) {
            if (error instanceof SessionLeaseLostError) throw error;
            const reported = await reportOperationalError(
              `Sync could not automatically compress ${candidate.filename}.`,
              error,
              pendingSync.systemId,
              { fallback: 'Compression failed; the original PDF remains available for review.' }
            );
            compressionFailures.push(`${candidate.filename}: ${reported.detail}`);
          } finally {
            processedActions++;
            updateProcessing(
              'Compressing Verified PDF Evidence',
              processedActions,
              actionTotal,
              candidate.filename
            );
          }
        }
      );
      const moved: string[] = [],
        archiveFailures: string[] = [],
        archivedIds = new Set<string>();
      await runEvidenceMoveBatches(
        selectedArchives,
        batch =>
          withStorageBatchTimeout(
            `Archiving ${batch.length} file${batch.length === 1 ? '' : 's'}`,
            signal => archiveEvidenceBatch(pendingSync.handle, batch, signal)
          ),
        async (candidate, outcome) => {
          try {
            if (!outcome.ok) throw outcome.error;
            moved.push(outcome.value);
            archivedIds.add(candidate.id);
          } catch (error) {
            if (error instanceof SessionLeaseLostError) throw error;
            const reported = await reportOperationalError(
              `Sync cleanup could not archive ${candidate.filename}.`,
              error,
              pendingSync.systemId,
              { fallback: 'Move to the organization Archive folder failed.' }
            );
            archiveFailures.push(`${candidate.filename}: ${reported.detail}`);
          } finally {
            processedActions++;
            updateProcessing(
              'Moving Superseded Evidence to Organization Archive',
              processedActions,
              actionTotal,
              candidate.filename
            );
          }
        }
      );
      const successfulArchives = selectedArchives.filter(candidate =>
          archivedIds.has(candidate.id)
        ),
        successfulRework = selectedRework.filter(candidate => reworkedIds.has(candidate.id)),
        reworkedPathKeys = new Set(successfulRework.map(candidate => scanPathKey(candidate.path))),
        baseUsers = [
          ...pendingSync.users,
          ...newDiscoveries.map(item =>
            approvedNewUserRecord(
              item.record,
              pendingSync.users.map(user => user.organization)
            )
          )
        ].map(user => {
          const removed = user.artifacts.filter(
            artifact => artifact.path && reworkedPathKeys.has(scanPathKey(artifact.path))
          );
          return {
            ...user,
            artifacts: user.artifacts
              .filter(
                artifact => !artifact.path || !reworkedPathKeys.has(scanPathKey(artifact.path))
              )
              .map(artifact => {
                const compressedResult = artifact.path
                  ? compressionResults.get(scanPathKey(artifact.path))
                  : undefined;
                return {
                  ...artifact,
                  filename:
                    compressedResult?.filename ??
                    compressionNames.get(artifact.filename) ??
                    artifact.filename,
                  path: compressedResult?.path ?? artifact.path
                };
              }),
            changes: removed.length
              ? [
                  ...(user.changes ?? []),
                  {
                    timestamp: new Date().toISOString(),
                    actor: currentActor(),
                    action: 'Mark Invalid Evidence REWORK',
                    description: `Removed ${removed.length} evidence association${removed.length === 1 ? '' : 's'} after the source was marked REWORK, or extracted to a REWORK PDF, for correction.`,
                    rolesBefore: [...user.roles],
                    rolesAfter: [...user.roles],
                    files: removed.map(artifact => artifact.filename)
                  }
                ]
              : user.changes
          };
        }),
        touchedArtifactKeys = new Set<string>();
      for (const [userId, matches] of byUser)
        for (const match of matches) touchedArtifactKeys.add(`${userId}:${match.kind}`);
      for (const item of newDiscoveries)
        for (const artifact of item.record.artifacts)
          touchedArtifactKeys.add(`${item.record.id}:${artifact.kind}`);
      for (const user of pendingSync.users)
        for (const artifact of user.artifacts)
          if (compressionNames.has(artifact.filename))
            touchedArtifactKeys.add(`${user.id}:${artifact.kind}`);
      for (const key of collisionWinners.keys()) touchedArtifactKeys.add(key);
      const structuralUsers = baseUsers.map(user => {
        const matches = byUser.get(user.id) ?? [],
          replacements = new Map<string, Artifact>(
            matches.map(match => {
              const compressedResult = compressionResults.get(scanPathKey(match.path));
              return [
                match.kind,
                {
                  kind: match.kind,
                  filename: compressedResult?.filename ?? match.filename,
                  path: compressedResult?.path ?? match.path
                }
              ];
            })
          ),
          organization =
            matches.find(match => match.organization)?.organization ?? user.organization,
          email = matches.find(match => match.email)?.email ?? user.email,
          affiliatedOrganizations =
            matches.find(match => match.affiliatedOrganizations)?.affiliatedOrganizations ??
            derivedAffiliatedOrganizations({ ...user, organization, email }),
          extractionProvenance = matches.reduce(
            (current, match) =>
              match.extractionProvenance
                ? mergeExtractionProvenance(current, match.extractionProvenance)
                : current,
            user.extractionProvenance
          ),
          archivedForUser = successfulArchives.filter(
            candidate =>
              candidate.userId === user.id && candidate.filename !== candidate.currentFilename
          ),
          collisionReplacements = Array.from(collisionWinners.entries()).filter(([key]) =>
            key.startsWith(`${user.id}:`)
          );
        for (const [, winner] of collisionReplacements)
          replacements.set(winner.kind, {
            kind: winner.kind,
            filename: winner.filename,
            path: winner.path
          });
        const collisionChanges = collisionReplacements.map(([, winner]): ChangeRecord => ({
          timestamp: new Date().toISOString(),
          actor: currentActor(),
          action: 'Resolve evidence filename collision',
          description: `The operator selected ${winner.incoming ? 'the incoming' : 'the already organized'} ${winner.kind} file as authoritative.`,
          rolesBefore: [...user.roles],
          rolesAfter: [...user.roles],
          files: [winner.filename]
        }));
        return {
          ...user,
          organization,
          email,
          affiliatedOrganizations,
          extractionProvenance,
          artifacts: [
            ...user.artifacts.filter(
              artifact =>
                !replacements.has(canonicalArtifactKind(artifact.kind)) &&
                !archivedForUser.some(
                  candidate =>
                    candidate.kind === canonicalArtifactKind(artifact.kind) &&
                    candidate.filename === artifact.filename
                )
            ),
            ...replacements.values()
          ],
          changes: [...(user.changes ?? []), ...collisionChanges]
        };
      });
      const currentProvenanceEvidence = (items: ScannedEvidence[]) =>
          items
            .filter(item => !insidePermanentSaarArchive(item.path))
            .map(item => ({
              ...item,
              folderOrganization: organizationFromFolderPath(
                item.path,
                pendingSync.handle.name,
                identityFromFilename(item.filename)
              )
            })),
        provenanceTargets = structuralUsers.flatMap(user =>
          user.artifacts
            .filter(artifact => touchedArtifactKeys.has(`${user.id}:${artifact.kind}`))
            .map(artifact => ({ user, artifact }))
        );
      let currentEvidence: ScannedEvidence[];
      if (isPortableRoot(pendingSync.handle)) {
        const portableHandle = pendingSync.handle,
          byPath = new Map(pendingSync.evidence.map(item => [scanPathKey(item.path), item])),
          remove = (path: string) => byPath.delete(scanPathKey(path)),
          add = (path: string, filename: string) =>
            byPath.set(scanPathKey(path), {
              id: path,
              path,
              filename,
              ref: { kind: 'portable', systemId: portableHandle.systemId, path, name: filename }
            });
        for (const move of matchedEvidenceMoves) {
          if (move.before.path) remove(move.before.path);
          if (move.after.path) add(move.after.path, move.after.filename);
        }
        for (const candidate of successfulRework) remove(candidate.path);
        for (const candidate of successfulArchives) remove(candidate.path);
        for (const candidate of selectedZips)
          if (compressedIds.has(candidate.id)) remove(candidate.path);
        for (const result of compressionResults.values()) add(result.path, result.filename);
        for (const candidate of selectedCollisions)
          if (collisionResolvedIds.has(candidate.id)) {
            remove(candidate.incoming.path);
            remove(candidate.existing.path);
            const result = collisionEvidenceResults.get(candidate.id);
            if (result) add(result.path, result.filename);
          }
        currentEvidence = currentProvenanceEvidence(Array.from(byPath.values()));
      } else {
        updateProcessing(
          'Refreshing Current Evidence Locations',
          processedActions,
          actionTotal,
          'Reading filenames, paths, sizes, and modified times only; PDF contents are not reopened.',
          'actions'
        );
        const provenanceLocations = await refreshEvidenceLocations(
          pendingSync.handle,
          undefined,
          undefined,
          pendingSync.organization,
          pendingSync.fullRescan
        );
        currentEvidence = currentProvenanceEvidence(provenanceLocations.evidence);
      }
      const verifyProvenance = (targets: typeof provenanceTargets, phase: string) =>
        verifySyncProvenance(
          targets,
          currentEvidence,
          match => hashEvidenceContainer(match.ref, match.filename),
          {
            concurrency: 4,
            onCompleted: (completed, total, index) =>
              updateProcessing(phase, completed, total, targets[index].artifact.filename, 'files')
          }
        );
      let provenanceResult = await verifyProvenance(
        provenanceTargets,
        'Verifying Updated Evidence Provenance'
      );
      const provenanceVerified = [...provenanceResult.verified];
      if (provenanceResult.failures.length) {
        updateProcessing(
          'Refreshing Stale Evidence References',
          0,
          provenanceResult.failures.length,
          'Refreshing filenames and paths once without reopening unrelated PDF contents.',
          'files'
        );
        const retryLocations = await refreshEvidenceLocations(
          pendingSync.handle,
          undefined,
          undefined,
          pendingSync.organization,
          pendingSync.fullRescan
        );
        currentEvidence = currentProvenanceEvidence(retryLocations.evidence);
        provenanceResult = await verifyProvenance(
          provenanceResult.failures.map(result => result.target),
          'Retrying Updated Evidence Provenance'
        );
        provenanceVerified.push(...provenanceResult.verified);
      }
      const provenanceFailures = provenanceResult.failures.map(
          result => `${result.target.artifact.filename}: ${oneLine(result.error)}`
        ),
        failedArtifactKeys = new Set(
          provenanceResult.failures.map(
            result =>
              `${result.target.user.id}:${canonicalArtifactKind(result.target.artifact.kind ?? '')}`
          )
        ),
        discoveredUserIds = new Set(newDiscoveries.map(item => item.record.id)),
        failedNewUserIds = new Set(
          provenanceResult.failures
            .filter(
              result =>
                discoveredUserIds.has(result.target.user.id) &&
                canonicalArtifactKind(result.target.artifact.kind ?? '') === 'SAAR'
            )
            .map(result => result.target.user.id)
        ),
        priorUsersById = new Map(pendingSync.users.map(user => [user.id, user])),
        eligibleStructuralUsers = structuralUsers
          .filter(user => !failedNewUserIds.has(user.id))
          .map(user => {
            const failedKinds = new Set(
              Array.from(failedArtifactKeys)
                .filter(key => key.startsWith(`${user.id}:`))
                .map(key => key.slice(user.id.length + 1))
            );
            if (!failedKinds.size) return user;
            const artifacts = user.artifacts.filter(
                artifact => !failedKinds.has(canonicalArtifactKind(artifact.kind))
              ),
              prior = priorUsersById.get(user.id);
            if (prior)
              for (const artifact of prior.artifacts)
                if (failedKinds.has(canonicalArtifactKind(artifact.kind))) artifacts.push(artifact);
            return {
              ...user,
              email: prior && failedKinds.has('SAAR') ? prior.email : user.email,
              artifacts
            };
          }),
        verifiedTouchedArtifactKeys = new Set(
          Array.from(touchedArtifactKeys).filter(
            key =>
              !failedArtifactKeys.has(key) && !failedNewUserIds.has(key.slice(0, key.indexOf(':')))
          )
        ),
        successfulReactivationIds = new Set(
          Array.from(approvedReactivations).filter(userId =>
            verifiedTouchedArtifactKeys.has(`${userId}:SAAR`)
          )
        ),
        reactivationById = new Map(
          pendingSync.reactivationCandidates.map(item => [item.userId, item])
        ),
        reactivationTimestamp = new Date().toISOString(),
        accountUpdatedUsers = eligibleStructuralUsers.map(user => {
          const match = (byUser.get(user.id) ?? []).find(
            candidate =>
              candidate.kind === 'SAAR' &&
              candidate.roles &&
              verifiedTouchedArtifactKeys.has(`${user.id}:SAAR`)
          );
          if (!match?.roles) return user;
          const roles = [...match.roles],
            privilegedTypes = normalizePrivilegedTypes(match.privilegedTypes ?? []);
          if (
            !saarAccountMetadataChanged(
              user,
              roles.includes('Privileged') ? 'Privileged' : 'General',
              privilegedTypes
            )
          )
            return user;
          const change: ChangeRecord = {
            timestamp: reactivationTimestamp,
            actor: currentActor(),
            action: 'Update account role from verified SAAR',
            description: changeDescription(
              `Verified SAAR ${match.filename} changed the account metadata to ${roles.join(', ')}${privilegedTypes.length ? ` (${privilegedTypes.map(type => `_${type}`).join(', ')})` : ''}.`
            ),
            rolesBefore: [...user.roles],
            rolesAfter: roles,
            files: [match.filename]
          };
          return {
            ...user,
            roles,
            privilegedTypes,
            privilegedUsernames: roles.includes('Privileged') ? user.privilegedUsernames : [],
            changes: [...(user.changes ?? []), change]
          };
        }),
        statusUpdatedUsers = accountUpdatedUsers.map(user => {
          if (!successfulReactivationIds.has(user.id)) return user;
          const item = reactivationById.get(user.id);
          if (!item) return user;
          const change: ChangeRecord = {
            timestamp: reactivationTimestamp,
            actor: currentActor(),
            action: 'Re-enable user from operator-approved Sync review',
            description: `Operator approved reactivation after verifying active SAAR ${item.filename} dated ${item.activeDate} is newer than disabled SAAR date ${item.disabledDate}.`,
            rolesBefore: [...user.roles],
            rolesAfter: [...user.roles],
            files: [item.filename]
          };
          return { ...user, disabled: false, changes: [...(user.changes ?? []), change] };
        }),
        cleanupUpdatedUserIds = new Set([
          ...successfulArchives.map(candidate => candidate.userId),
          ...pendingSync.users
            .filter(user =>
              user.artifacts.some(
                artifact => artifact.path && reworkedPathKeys.has(scanPathKey(artifact.path))
              )
            )
            .map(user => user.id),
          ...Array.from(collisionWinners.keys(), key => key.slice(0, key.indexOf(':')))
        ]),
        updatedUserIds = new Set([
          ...Array.from(verifiedTouchedArtifactKeys, value => value.slice(0, value.indexOf(':'))),
          ...pendingSync.disabledStatusUpdates.map(item => item.userId),
          ...successfulReactivationIds,
          ...cleanupUpdatedUserIds
        ]),
        provenanceEvidence = provenanceVerified.map(result => result.evidence),
        nextUsers = applySyncArtifactProvenance(
          statusUpdatedUsers,
          verifiedTouchedArtifactKeys,
          provenanceEvidence,
          reactivationTimestamp,
          currentActor()
        ).map(user =>
          updatedUserIds.has(user.id) ? clearComplianceNotificationHistory(user) : user
        ),
        remainingCandidates = retryableSyncCandidates(
          pendingSync.candidates,
          matchedResult.candidates,
          approved,
          failedArtifactKeys
        ),
        remainingReactivationCandidates = pendingSync.reactivationCandidates.filter(
          item =>
            approvedReactivations.has(item.userId) && !successfulReactivationIds.has(item.userId)
        ),
        remainingNewUsers = [
          ...newDiscoveries.filter(item => failedNewUserIds.has(item.record.id)),
          ...matchedDiscoveryRemaining
        ],
        appliedCandidateCount = Math.max(
          0,
          approved.size -
            remainingCandidates.filter(candidate => !candidate.id.startsWith('identity-match:'))
              .length
        ),
        appliedNewUserCount = Math.max(0, newDiscoveries.length - failedNewUserIds.size),
        appliedExistingMatchCount = successfulMatchedProfileCount(
          matchedResult.candidates,
          verifiedTouchedArtifactKeys
        );
      updateProcessing('Saving Verified Database and Backup', processedActions, actionTotal);
      setSystems(pendingSync.systems);
      setUsers(nextUsers);
      setSelected(pendingSync.systemId);
      await writeSystemManifest(
        pendingSync.handle,
        pendingSync.systemId,
        pendingSync.systems,
        nextUsers
      );
      let journalFailure = '';
      if (!provenanceFailures.length)
        try {
          await commitSyncRuns(pendingSync.handle, pendingSync.syncRunIds);
        } catch (error) {
          if (error instanceof SessionLeaseLostError) throw error;
          const reported = await reportOperationalError(
            'Sync database saved, but journal finalization needs review.',
            error,
            pendingSync.systemId
          );
          journalFailure = reported.detail;
        }
      processedActions++;
      updateProcessing(
        'Preparing Clean Up From the Completed Scan',
        processedActions,
        actionTotal,
        newDiscoveries.length || appliedExistingMatchCount
          ? `${newDiscoveries.length} newly ingested user record${newDiscoveries.length === 1 ? '' : 's'} and ${appliedExistingMatchCount} operator-confirmed existing profile match${appliedExistingMatchCount === 1 ? '' : 'es'} will be checked against the scanned evidence.`
          : undefined
      );
      const failures = [
          ...(journalFailure ? [journalFailure] : []),
          ...matchedDiscoveryFailures,
          ...provenanceFailures,
          ...collisionFailures,
          ...reworkFailures,
          ...compressionFailures,
          ...archiveFailures
        ],
        remainingEvidence = currentEvidence,
        refreshedActiveEvidence = remainingEvidence.filter(
          item =>
            !insideOrganizationRework(item.path) &&
            !insideArchiveTree(item.path) &&
            !insidePermanentSaarArchive(item.path) &&
            evidenceFilenamePassesStorageGate(
              item.filename,
              organizationFromFolderPath(
                item.path,
                pendingSync.handle.name,
                identityFromFilename(item.filename)
              ),
              pendingSync.systemId
            )
        ),
        remainingCollisions = retainUnfinishedCleanup(
          pendingSync.collisionCandidates,
          collisionResolvedIds
        ),
        remainingRework = retainUnfinishedCleanup(pendingSync.reworkCandidates, reworkedIds),
        unfinishedArchives = retainUnfinishedCleanup(pendingSync.archiveCandidates, archivedIds)
          .filter(
            candidate =>
              !candidate.requiresCandidateId || approved.has(candidate.requiresCandidateId)
          )
          .map(candidate => ({ ...candidate, requiresCandidateId: undefined })),
        detectedArchives = duplicateArchiveCandidates(
          nextUsers,
          refreshedActiveEvidence,
          [],
          pendingSync.handle.name
        ),
        remainingArchives = distinctByPath([...unfinishedArchives, ...detectedArchives]),
        excludedCleanupPaths = [
          ...remainingArchives.map(candidate => candidate.path),
          ...remainingRework.map(candidate => candidate.path),
          ...remainingCollisions.flatMap(candidate => [
            candidate.incoming.path,
            candidate.existing.path
          ])
        ],
        excludedCleanupKeys = new Set(
          excludedCleanupPaths.map(path => path.replaceAll('\\', '/').toUpperCase())
        ),
        unfinishedZips = retainUnfinishedCleanup(pendingSync.zipCandidates, compressedIds).filter(
          candidate => !excludedCleanupKeys.has(candidate.path.replaceAll('\\', '/').toUpperCase())
        ),
        detectedZips = selectLoosePdfCleanupCandidates(
          refreshedActiveEvidence,
          nextUsers,
          (item, user) =>
            filenameIdentityMatches(item.filename, user) &&
            requiredKinds(user).some(kind =>
              filenameMatchesKind(item.filename, kind, user.systemId)
            ),
          excludedCleanupPaths,
          item => insideActiveOrganizationFolder(item.path, pendingSync.handle.name)
        ).map(item => ({
          id: `zip:${item.id}`,
          filename: item.filename,
          path: item.path,
          ref: item.ref
        })),
        remainingZips = distinctByPath([...unfinishedZips, ...detectedZips]),
        remainingCount =
          remainingArchives.length +
          remainingZips.length +
          remainingRework.length +
          remainingCollisions.length,
        remainingUpdateCount = remainingCandidates.length + remainingNewUsers.length,
        remainingReviewCount = remainingCount + remainingUpdateCount,
        continueToCleanup = remainingCount > 0;
      updateHealth(pendingSync.systemId, { lastSync: new Date().toISOString() });
      const missingEmailUsers = newDiscoveries.filter(
        item =>
          !failedNewUserIds.has(item.record.id) &&
          item.missingOfficialEmail &&
          !item.record.email.trim()
      ).length;
      warnAuditFailure(
        await appendAudit(
          `${syncModeLabel(pendingSync.mode).toUpperCase()} APPLY: applied ${appliedCandidateCount} independently verified artifact updates, ${appliedExistingMatchCount} operator-confirmed existing profile matches, and ${appliedNewUserCount} discovered users; ${missingEmailUsers} successfully committed discovered user${missingEmailUsers === 1 ? ' requires' : 's require'} manual Official Email entry; deferred ${remainingUpdateCount} update${remainingUpdateCount === 1 ? '' : 's'} after per-file verification failure; operator approved ${successfulReactivationIds.size} account reactivation${successfulReactivationIds.size === 1 ? '' : 's'} backed by a newer verified active SAAR; resolved ${collisionResolvedIds.size} evidence filename collisions; applied ${pendingSync.disabledStatusUpdates.length} disabled account status update${pendingSync.disabledStatusUpdates.length === 1 ? '' : 's'} from the newest dated SAAR; moved ${reworked.length} correction evidence file${reworked.length === 1 ? '' : 's'} to REWORK filenames in their organization folders, extracting invalid ZIPs to loose PDFs; compressed ${compressed.length} verified loose PDFs selected by the operator or required for database ingestion and removed their source PDFs after ZIP verification; moved ${moved.length} operator-selected duplicate or superseded files to organization Archive folders; automatically re-evaluated first-scan evidence after user ingestion; deferred ${remainingCount} cleanup actions; ${pendingSync.unmatched.length} unmatched and ${pendingSync.rejected.length} rejected evidence files; scanned ${pendingSync.scanned} files in ${pendingSync.scanDurationMs} milliseconds`,
          pendingSync.systemId
        )
      );
      const remainingSync = remainingReviewCount
          ? {
              ...pendingSync,
              baseSaveGeneration: saveGenerations.current(pendingSync.systemId),
              users: nextUsers,
              evidence: remainingEvidence,
              candidates: remainingCandidates,
              newUsers: remainingNewUsers,
              disabledStatusUpdates: [],
              reactivationCandidates: remainingReactivationCandidates,
              collisionCandidates: remainingCollisions,
              archiveCandidates: remainingArchives,
              zipCandidates: remainingZips,
              reworkCandidates: remainingRework,
              rejected: pendingSync.rejected.filter(
                item => !item.path || !reworkedIds.has(`rework:${item.path}`)
              )
            }
          : null,
        reopenCleanupReview =
          provenanceFailures.length > 0 ||
          matchedDiscoveryFailures.length > 0 ||
          shouldReopenCleanupReview(requestedActionCount, remainingCount);
      rememberSyncReview(pendingSync.systemId, remainingSync, pendingSync.systems, nextUsers);
      if (remainingSync) pendingSyncBySystem.current.set(pendingSync.systemId, remainingSync);
      else pendingSyncBySystem.current.delete(pendingSync.systemId);
      setPendingSync(remainingSync);
      setModal(reopenCleanupReview ? 'sync-review' : null);
      setSyncText(
        `Applied ${appliedCandidateCount + appliedExistingMatchCount + appliedNewUserCount + pendingSync.disabledStatusUpdates.length + successfulReactivationIds.size + collisionResolvedIds.size} Updates`
      );
      setTimeout(() => setSyncText('Sync'), 2200);
      const completedCleanUp =
          reworked.length + compressed.length + moved.length + collisionResolvedIds.size,
        completionPhase = failures.length
          ? 'Completed With Review Items'
          : continueToCleanup
            ? reopenCleanupReview
              ? 'Verified Sync Complete · Clean Up Ready'
              : 'Review Finished · Clean Up Deferred'
            : 'Verified Sync Complete';
      finishProcessing(
        completionPhase,
        processedActions,
        actionTotal,
        `${appliedCandidateCount} artifact update${appliedCandidateCount === 1 ? '' : 's'}, ${appliedExistingMatchCount} operator-confirmed existing profile match${appliedExistingMatchCount === 1 ? '' : 'es'}, ${appliedNewUserCount} new user${appliedNewUserCount === 1 ? '' : 's'}, ${pendingSync.disabledStatusUpdates.length} disabled status update${pendingSync.disabledStatusUpdates.length === 1 ? '' : 's'}, ${successfulReactivationIds.size} operator-approved reactivation${successfulReactivationIds.size === 1 ? '' : 's'}, and ${completedCleanUp} clean-up action${completedCleanUp === 1 ? '' : 's'} completed.${remainingUpdateCount ? ` ${remainingUpdateCount} failed evidence update${remainingUpdateCount === 1 ? ' remains' : 's remain'} available for retry without rescanning.` : ''}${continueToCleanup ? ` ${remainingCount} clean-up action${remainingCount === 1 ? ' is' : 's are'} ready from the main Clean Up button.` : ''}${failures.length ? ` ${failures.length} independent action${failures.length === 1 ? '' : 's'} needs follow-up review.` : ''}`
      );
      if (failures.length)
        notify(
          `${appliedCandidateCount} artifact update(s), ${appliedExistingMatchCount} existing profile match(es), ${appliedNewUserCount} new user(s), ${successfulReactivationIds.size} reactivation(s), and ${completedCleanUp} clean-up action(s) completed. ${failures.length} independent action(s) need follow-up review; the remaining review is still available:\n\n${failures.join('\n')}`,
          'warning',
          'Sync Completed With Review Items'
        );
    } catch (error) {
      const failedSystemId = pendingSync.systemId;
      pendingSyncBySystem.current.set(failedSystemId, pendingSync);
      setPendingSync(pendingSync);
      setSyncText('Sync');
      if (error instanceof SessionLeaseLostError) {
        setSessionState('blocked');
        setSessionMessage(
          'Verified Sync paused after the exclusive folder session was lost. Reconnect to resume the preserved review; completed file actions remain recoverable and will be reconciled.'
        );
        const reported = await reportOperationalError(
          'Verified Sync paused after session lease loss.',
          error,
          failedSystemId,
          { audit: false, fallback: 'The exclusive folder session was lost.' }
        );
        setModal(null);
        failProcessing(
          'Verified Sync Paused',
          `${reported.message} The current Sync review was preserved so the remaining actions can be resumed after reconnection.`
        );
        return;
      }
      const reported = await showOperationalError(
        'Verified Sync update failed.',
        error,
        failedSystemId,
        { fallback: 'The verified Sync updates could not be applied.' }
      );
      setModal('sync-review');
      failProcessing(
        'Verified Sync Failed',
        `${reported.message} The current Sync review and Clean Up actions were preserved. Deselect or resolve the failed update, then continue other actions without rescanning.`
      );
    } finally {
      finishLauncherOperation?.();
      syncInProgress.current = false;
      lastActivity.current = Date.now();
      setSyncRunning(false);
    }
  }

  return { syncMapped, applyVerifiedSync };
}
