'use client';
import { useState } from 'react';
import type { AuditView } from '../application/tracker-workflow-types.ts';
import type { ReconciliationIssue } from '../application/workflow-utils.ts';
import type { RestoreCandidate, RestoreDrillResult } from '../components/RecoveryPanel.tsx';
import type { OperatorDirectoryEntry } from '../infrastructure/portable-contracts.ts';

/**
 * What the Restore, Audit Log, and Operator Directory windows show: the storage maintenance service fills it and
 * the page's pop-up windows read it.
 */
export function useMaintenanceDialogState() {
  const [restoreCandidates, setRestoreCandidates] = useState<RestoreCandidate[]>([]),
    [restoreLoading, setRestoreLoading] = useState(false),
    [restoreSaving, setRestoreSaving] = useState(false),
    [restoreDrill, setRestoreDrill] = useState<RestoreDrillResult | null>(null),
    [restoreDrillLoading, setRestoreDrillLoading] = useState(false),
    [auditView, setAuditView] = useState<AuditView | null>(null),
    [auditLoading, setAuditLoading] = useState(false),
    [auditError, setAuditError] = useState(''),
    [operatorDirectory, setOperatorDirectory] = useState<OperatorDirectoryEntry[]>([]),
    [operatorDirectoryLoading, setOperatorDirectoryLoading] = useState(false),
    [operatorDirectoryError, setOperatorDirectoryError] = useState('');
  return {
    restoreCandidates,
    setRestoreCandidates,
    restoreLoading,
    setRestoreLoading,
    restoreSaving,
    setRestoreSaving,
    restoreDrill,
    setRestoreDrill,
    restoreDrillLoading,
    setRestoreDrillLoading,
    auditView,
    setAuditView,
    auditLoading,
    setAuditLoading,
    auditError,
    setAuditError,
    operatorDirectory,
    setOperatorDirectory,
    operatorDirectoryLoading,
    setOperatorDirectoryLoading,
    operatorDirectoryError,
    setOperatorDirectoryError
  };
}

/** What the Reconciliation window shows: the reconciliation service fills it and the pop-up window reads it. */
export function useReconciliationState() {
  const [reconciliationIssues, setReconciliationIssues] = useState<ReconciliationIssue[]>([]),
    [reconciliationLoading, setReconciliationLoading] = useState(false),
    [reconciliationError, setReconciliationError] = useState(''),
    [reconciliationReportGenerating, setReconciliationReportGenerating] = useState(false),
    [reconciliationReportStatus, setReconciliationReportStatus] = useState(''),
    [reconciliationSavedAt, setReconciliationSavedAt] = useState('');
  return {
    reconciliationIssues,
    setReconciliationIssues,
    reconciliationLoading,
    setReconciliationLoading,
    reconciliationError,
    setReconciliationError,
    reconciliationReportGenerating,
    setReconciliationReportGenerating,
    reconciliationReportStatus,
    setReconciliationReportStatus,
    reconciliationSavedAt,
    setReconciliationSavedAt
  };
}
