import type { Dispatch, SetStateAction } from 'react';
import { saarReadFromFields } from '../application/saar-read-result.ts';
import { type EvidenceHandle } from '../application/tracker-workflow-types.ts';
import { signatureRequiredKindsUnder } from '../domain/requirement-policy.ts';
import { kindLabelFor, requirementPolicyFor } from '../domain/user-requirements.ts';
import { isRecordedEvidence, signatureRequiredFor } from '../lib/evidence-signature.ts';
import { artifactKindFromFilename } from '../lib/filename-utils.ts';
import { withoutReworkMarker } from '../lib/rework-marker.ts';
import { type SyncMode } from '../lib/sync-mode-utils.ts';
import { hashEvidencePdf, organizationFolderNames, readSaar } from './evidence-storage.ts';
import type { createFolderMapping } from './folder-mapping.ts';
import { type PageContext } from './page-context.ts';
import { showOperationalError } from './page-helpers.ts';
import { type SessionRuntime } from './session-runtime.ts';
import { isPortableRoot, rootFor } from './storage-session.ts';
import type { createSyncSession } from './sync-session.ts';

/** What reading each scanned file once per Sync uses from the page. */
export type SyncEvidenceReaderContext = Pick<SessionRuntime, 'syncDigests'> & {
  /** Evidence already recorded for a user, which stays accepted whatever the system's signature setting. */
  recordedEvidence: ReadonlySet<string>;
};

/**
 * Reading a scanned file's SAAR fields and PDF hash from what this Sync's content check already learned, and the
 * evidence type a scanned file must be signed as. The page calls this on every render.
 */
export function createSyncEvidenceReaders(context: SyncEvidenceReaderContext) {
  const { recordedEvidence, syncDigests } = context;
  /** A SAAR's fields from this Sync's content check when they are known; otherwise the file is read as before. */
  const readSaarOnce = async (
    evidence: { ref: EvidenceHandle; path: string; size?: number; lastModifiedUnixMs?: number },
    signal: AbortSignal,
    recover: boolean
  ) => {
    const digest = syncDigests.current.find(evidence),
      known =
        digest?.saarFields && !digest.encryptedPdf
          ? saarReadFromFields(digest.saarFields, digest.pdfName, recover)
          : undefined;
    return known ?? readSaar(evidence.ref, signal, recover);
  };
  /** A PDF's content hash from this Sync's content check when it is known; otherwise the file is read and hashed. */
  const hashPdfOnce = async (
    item: {
      ref: EvidenceHandle;
      path: string;
      filename: string;
      size?: number;
      lastModifiedUnixMs?: number;
    },
    signal: AbortSignal
  ) =>
    syncDigests.current.find(item)?.pdfSha256 ?? hashEvidencePdf(item.ref, item.filename, signal);
  /** The evidence type a scanned file must be signed as: its system requires that type signed, and the file is not already recorded. */
  function syncSignatureRequirement(systemId: string, filename: string, path: string) {
    return isRecordedEvidence(recordedEvidence, systemId, filename, path)
      ? undefined
      : signatureRequiredFor(
          artifactKindFromFilename(withoutReworkMarker(filename), systemId),
          signatureRequiredKindsUnder(requirementPolicyFor(systemId)),
          required => kindLabelFor(required, systemId)
        );
  }
  return { readSaarOnce, hashPdfOnce, syncSignatureRequirement };
}

/** What starting and stopping Sync uses from the page. */
export type SyncLaunchContext = Pick<
  PageContext,
  'effectiveSelected' | 'syncAbort' | 'systems' | 'users'
> & {
  mapFolder: ReturnType<typeof createFolderMapping>['mapFolder'];
  setModal: (modal: null) => void;
  setSyncOrganizations: Dispatch<SetStateAction<string[]>>;
  setSyncScopeOpen: Dispatch<SetStateAction<boolean>>;
  setSyncText: Dispatch<SetStateAction<string>>;
  syncMapped: ReturnType<typeof createSyncSession>['syncMapped'];
};

/**
 * Opening the Sync scope, starting Sync (mapping the folder first when the system has none), and stopping it. The
 * page calls this on every render, so each function sees that render's state.
 */
export function createSyncLaunch(context: SyncLaunchContext) {
  const {
    effectiveSelected,
    mapFolder,
    setModal,
    setSyncOrganizations,
    setSyncScopeOpen,
    setSyncText,
    syncAbort,
    syncMapped,
    systems,
    users
  } = context;
  async function sync(forceFull = false, organization?: string, syncMode: SyncMode = 'daily') {
    let systemId = effectiveSelected,
      h = rootFor(systemId);
    if (!h) {
      const mapped = await mapFolder(systemId);
      if (!mapped) return;
      h = mapped.handle;
      systemId = mapped.systemId;
    }
    await syncMapped(systemId, h, systems, users, forceFull, organization, syncMode);
  }
  async function openSyncScope() {
    let systemId = effectiveSelected,
      h = rootFor(systemId);
    if (!h) {
      const mapped = await mapFolder(systemId);
      if (!mapped) return;
      h = mapped.handle;
      systemId = mapped.systemId;
    }
    try {
      setSyncOrganizations(
        isPortableRoot(h)
          ? await organizationFolderNames(h)
          : Array.from(
              new Set(
                users.filter(user => user.systemId === systemId).map(user => user.organization)
              )
            ).sort()
      );
      setModal(null);
      setSyncScopeOpen(true);
    } catch (error) {
      await showOperationalError('Sync scope could not be loaded.', error, systemId, {
        fallback: 'The organization folder list could not be read.'
      });
    }
  }
  function stopSync() {
    syncAbort.current?.abort();
    setSyncText('Stopping…');
  }
  return { sync, openSyncScope, stopSync };
}
