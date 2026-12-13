'use client';
import { useEffect } from 'react';
import { preloadPopupWindows } from '../components/PageModals.tsx';
import type { RecognitionAlias, SystemRecord, UserRecord } from '../domain/tracker-models.ts';
import type { SessionState } from '../services/page-context.ts';
import type { AccessMode } from '../lib/session-utils.ts';

/** Loads the pop-up windows' code once the browser is idle, or after two seconds where it cannot say. */
export function usePopupPreload() {
  useEffect(() => {
    const idle = (
      globalThis as {
        requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      }
    ).requestIdleCallback;
    if (idle) {
      idle(preloadPopupWindows, { timeout: 5000 });
      return;
    }
    const timer = setTimeout(preloadPopupWindows, 2000);
    return () => clearTimeout(timer);
  }, []);
}

type ShutdownRequestInput = {
  prepareShutdown: (reason: string) => Promise<unknown>;
  accessMode: AccessMode;
  systems: SystemRecord[];
  users: UserRecord[];
  recognitionAliases: RecognitionAlias[];
  sessionId: string;
  sessionState: SessionState;
};

/** Prepares the session for shutdown when the launcher asks for it or the browser window closes. */
export function useShutdownRequests(input: ShutdownRequestInput) {
  const {
    prepareShutdown,
    accessMode,
    systems,
    users,
    recognitionAliases,
    sessionId,
    sessionState
  } = input;
  // prepareShutdown closes over the same current values listed below.
  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    const requested = (event: Event) => {
        event.preventDefault();
        void prepareShutdown((event as CustomEvent<{ reason?: string }>).detail?.reason || 'idle');
      },
      closing = () => {
        void prepareShutdown('browser window closed');
      };
    window.addEventListener('tracker-shutdown-request', requested);
    window.addEventListener('pagehide', closing);
    return () => {
      window.removeEventListener('tracker-shutdown-request', requested);
      window.removeEventListener('pagehide', closing);
    };
  }, [accessMode, systems, users, recognitionAliases, sessionId, sessionState]);
  /* eslint-enable react-hooks/exhaustive-deps */
}

/** Opens the Sync scope window again when a finished Sync review asks to start another Sync. */
export function useStartAnotherSync(openSyncScope: () => Promise<unknown>) {
  useEffect(() => {
    const startAnotherSync = () => void openSyncScope();
    window.addEventListener('tracker:start-another-sync', startAnotherSync);
    return () => window.removeEventListener('tracker:start-another-sync', startAnotherSync);
  });
}
