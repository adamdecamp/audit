'use client';
import { useCallback } from 'react';
import { sha256Hex } from '../application/backup-utils.ts';
import { csvRows } from '../application/csv-utils.ts';
import type { SystemCommitPayloadCache } from '../application/system-commit-service.ts';
import type { RecognitionAlias, SystemRecord, UserRecord } from '../domain/tracker-models.ts';

/**
 * A system's committed state and its full save payload, built through the page's payload cache so an unchanged
 * system is hashed and serialized only once. Both default to the current recognition aliases.
 */
export function useSystemCommitPayloads(
  systemPayloadCache: SystemCommitPayloadCache,
  recognitionAliases: RecognitionAlias[]
) {
  const systemCommitState = useCallback(
    (
      nextSystems: SystemRecord[],
      nextUsers: UserRecord[],
      systemId: string,
      nextAliases = recognitionAliases
    ) =>
      systemPayloadCache.getState(
        nextSystems,
        nextUsers,
        systemId,
        { hashState: sha256Hex, buildCsv: csvRows },
        nextAliases
      ),
    [systemPayloadCache, recognitionAliases]
  );
  function systemCommitPayload(
    nextSystems: SystemRecord[],
    nextUsers: UserRecord[],
    systemId: string,
    nextAliases = recognitionAliases
  ) {
    return systemPayloadCache.get(
      nextSystems,
      nextUsers,
      systemId,
      { hashState: sha256Hex, buildCsv: csvRows },
      nextAliases
    );
  }
  return { systemCommitState, systemCommitPayload };
}
