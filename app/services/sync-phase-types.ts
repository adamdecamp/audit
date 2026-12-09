import {
  type CollisionStage,
  type ScannedEvidence
} from '../application/tracker-workflow-types.ts';
import { type PageContext } from './page-context.ts';
import { type createSyncScan } from './sync-scan.ts';

/** What one folder scan of a Sync returns. */
export type SyncScanResult = Awaited<ReturnType<ReturnType<typeof createSyncScan>>>;

/** A filename collision found while a Sync renames or files evidence, before its candidates are built. */
export type CollisionDraft = {
  stage: CollisionStage;
  incoming: ScannedEvidence;
  targetPath: string;
  targetFilename: string;
  targetFolder?: string;
};

/** Records a collision for review, once per incoming file and target. */
export type QueueCollision = (
  stage: CollisionStage,
  incoming: ScannedEvidence,
  targetPath: string,
  targetFilename: string,
  targetFolder?: string
) => void;

/** Reports the progress of a long Sync step. */
export type UpdateProcessing = PageContext['updateProcessing'];

/** A SAAR file read for one account: whose it is, where it is filed, and the account it grants. */
export type SaarAccountFile = {
  evidence: ScannedEvidence;
  filename: string;
  identity: { last: string; first: string };
  organization: string;
  role: 'General' | 'Privileged';
  privilegedTypes: string[];
};
