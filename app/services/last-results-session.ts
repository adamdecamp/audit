import type { Dispatch, SetStateAction } from 'react';
import { sha256Hex } from '../application/backup-utils.ts';
import {
  clearLastResult,
  lastResultsNotice,
  readLastResults,
  recordsFingerprint,
  restoredSyncReview,
  saveLastResult,
  savedSyncReview,
  type LastResultKind
} from '../application/last-results.ts';
import { type PendingSync } from '../application/tracker-workflow-types.ts';
import type { LastResultsState } from '../components/LastResultsPanel.tsx';
import { type SystemRecord, type UserRecord } from '../domain/tracker-models.ts';
import { notify } from '../lib/notifications.ts';
import { outlookRequest } from './page-helpers.ts';
import { type PageContext } from './page-context.ts';
import { currentActor, isPortableRoot, rootFor } from './storage-session.ts';

/** What the saved Last Results use from the page. */
export type LastResultsContext = Pick<
  PageContext,
  | 'effectiveSelected'
  | 'pendingSyncBySystem'
  | 'recognitionAliases'
  | 'saveGenerations'
  | 'setPendingSync'
  | 'systems'
  | 'users'
> & {
  setLastResults: Dispatch<SetStateAction<LastResultsState | null>>;
};

/** Saved results already announced in this page, so reopening the same system never repeats the notice. */
const lastResultsNoticed = new Set<string>();

/**
 * Loading, saving, and discarding the Sync review and reconciliation results the launcher keeps for each system.
 * The page calls this on every render, so each function sees that render's state, as it did when these were
 * declared inside the page component.
 */
export function createLastResultsSession(context: LastResultsContext) {
  const {
    effectiveSelected,
    pendingSyncBySystem,
    recognitionAliases,
    saveGenerations,
    setLastResults,
    setPendingSync,
    systems,
    users
  } = context;
  async function loadLastResults(systemId: string, announce: boolean) {
    const root = rootFor(systemId),
      request = outlookRequest(systemId);
    if (!systemId || !root || !isPortableRoot(root) || !request) return;
    const saved = await readLastResults(request, systemId, root.systemId),
      inMemory = pendingSyncBySystem.current.has(systemId),
      syncCurrent =
        !!saved.sync &&
        (inMemory ||
          (await recordsFingerprint(systems, users, recognitionAliases, systemId, sha256Hex)) ===
            saved.sync.baseStateHash);
    if (saved.sync && syncCurrent && !inMemory) {
      const review = restoredSyncReview(saved.sync, root, saveGenerations.current(systemId));
      pendingSyncBySystem.current.set(systemId, review);
      setPendingSync(review);
    }
    setLastResults({ ...saved, syncCurrent, systemId });
    const key = `${systemId}:${saved.sync?.savedAtUtc}:${saved.reconciliation?.savedAtUtc}`,
      message = announce && !inMemory ? lastResultsNotice(saved, syncCurrent) : '';
    if (message && !lastResultsNoticed.has(key)) {
      lastResultsNoticed.add(key);
      notify(message, 'info', 'Saved Results Available');
    }
  }
  const rememberSyncReview = (
    systemId: string,
    review: PendingSync | null,
    baseSystems: SystemRecord[] = [],
    baseUsers: UserRecord[] = []
  ) => {
    const request = outlookRequest(systemId);
    if (request)
      void (async () => {
        if (!review) {
          await clearLastResult(request, 'sync');
          return;
        }
        const saved = savedSyncReview(
          review,
          await recordsFingerprint(baseSystems, baseUsers, recognitionAliases, systemId, sha256Hex),
          currentActor()
        );
        await saveLastResult(request, saved);
        setLastResults(current => current && { ...current, sync: saved, syncCurrent: true });
      })().catch(() => undefined);
  };
  async function discardLastResult(kind: LastResultKind) {
    const request = outlookRequest(effectiveSelected);
    if (request) await clearLastResult(request, kind).catch(() => undefined);
    setLastResults(current => current && { ...current, [kind]: null });
  }
  return { loadLastResults, rememberSyncReview, discardLastResult };
}
