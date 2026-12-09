import { launcherPost } from '../infrastructure/launcher-session-client.ts';
import { PortableStorageBusyError } from '../lib/portable-request-utils.ts';
import { automaticSaveAllowed } from '../lib/session-utils.ts';
import {
  backgroundSaveDebounceMs,
  reportOperationalError,
  rootFor,
  trackerWindow
} from './storage-session.ts';
import { type PageContext } from './page-context.ts';

/** What the background save uses from the page. */
export type BackgroundSaveContext = Pick<
  PageContext,
  | 'accessMode'
  | 'sessionState'
  | 'setSessionMessage'
  | 'setSessionState'
  | 'syncRunning'
  | 'systems'
  | 'updateHealth'
  | 'users'
  | 'writeSystemManifest'
> & { hydrated: boolean; selected: string };

/**
 * Saves the actively leased system shortly after its records change, coalescing rapid edits; explicit operations
 * still save immediately. The page's save effect calls this with that render's state and returns the cleanup it
 * gives back, which cancels a pending save.
 */
export function scheduleBackgroundSave(context: BackgroundSaveContext) {
  const {
    accessMode,
    hydrated,
    selected,
    sessionState,
    setSessionMessage,
    setSessionState,
    syncRunning,
    systems,
    updateHealth,
    users,
    writeSystemManifest
  } = context;
  if (!automaticSaveAllowed(hydrated, sessionState, syncRunning, accessMode)) return;
  const systemId = selected || trackerWindow().__activeSystemId,
    root = rootFor(systemId);
  if (!systemId || !root) return;
  let cancelled = false,
    timer: number | undefined;
  const save = async (attempt = 0) => {
    try {
      await writeSystemManifest(root, systemId, systems, users);
      if (!cancelled)
        setSessionMessage(current =>
          current.startsWith('A background save was deferred') ? '' : current
        );
    } catch (error) {
      if (cancelled) return;
      if (error instanceof PortableStorageBusyError) {
        setSessionMessage(
          'A background save was deferred while another verified storage operation was finishing. Your exclusive session remains active.'
        );
        updateHealth(systemId, {
          status: 'checking',
          message: 'Background save deferred until the active storage operation completes.'
        });
        if (attempt < 12) {
          timer = window.setTimeout(() => void save(attempt + 1), 5000);
          return;
        }
        await reportOperationalError(
          'Automatic shared-system save remained deferred for one minute.',
          error,
          systemId
        );
        updateHealth(systemId, {
          status: 'error',
          message:
            'Background save remains pending; the session is still active and the next record change or shutdown will retry it.'
        });
        return;
      }
      const reported = await reportOperationalError(
        'Automatic shared-system save failed.',
        error,
        systemId
      );
      setSessionMessage(reported.message);
      setSessionState('blocked');
    }
  };
  // Coalesce rapid edits; explicit operations still save immediately.
  void launcherPost('/api/backup-dirty', true);
  timer = window.setTimeout(() => void save(), backgroundSaveDebounceMs);
  return () => {
    cancelled = true;
    if (timer !== undefined) window.clearTimeout(timer);
  };
}
