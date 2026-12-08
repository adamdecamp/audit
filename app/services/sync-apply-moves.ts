import { runEvidenceMoveBatches } from '../application/evidence-move-batch.ts';
import {
  archiveEvidenceBatch,
  compressEvidenceBatch,
  reworkEvidenceBatch,
  withStorageBatchTimeout
} from './evidence-storage.ts';
import { SessionLeaseLostError } from '../lib/portable-request-utils.ts';
import { reportOperationalError } from './storage-session.ts';
import { scanPathKey } from './system-storage.ts';
import type { SyncSessionContext } from './sync-session.ts';
import type {
  ArchiveCandidate,
  PendingSync,
  ReworkCandidate,
  ZipCandidate
} from '../application/tracker-workflow-types.ts';

/** What moveVerifiedSyncEvidence uses from applyVerifiedSync. */
export type MoveVerifiedSyncEvidenceInput = {
  actionTotal: number;
  pendingSync: PendingSync;
  processedActions: number;
  selectedArchives: ArchiveCandidate[];
  selectedRework: ReworkCandidate[];
  selectedZips: ZipCandidate[];
  updateProcessing: SyncSessionContext['updateProcessing'];
};

/**
 * Verified Sync's evidence moves: runs the selected Rework, PDF compression and archive moves in batches and records
 * which succeeded and which failed. Moved unchanged from applyVerifiedSync.
 */
export async function moveVerifiedSyncEvidence(input: MoveVerifiedSyncEvidenceInput) {
  const {
    actionTotal,
    pendingSync,
    selectedArchives,
    selectedRework,
    selectedZips,
    updateProcessing
  } = input;
  let { processedActions } = input;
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
  return {
    archiveFailures,
    archivedIds,
    compressed,
    compressedIds,
    compressionFailures,
    compressionNames,
    compressionResults,
    moved,
    reworkFailures,
    reworked,
    reworkedIds,
    processedActions
  };
}
