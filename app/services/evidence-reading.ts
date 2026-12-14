// Evidence files, reading evidence files: ZIP packaging, PDF text and SAAR form fields, and evidence hashes, for both launcher and browser folders.
// Split unchanged out of evidence-storage.ts.
import { zip } from 'fflate';
import { sha256Bytes } from '../application/backup-utils.ts';
import { inspectEvidenceBytes } from '../application/evidence-validation.ts';
import {
  OperationTimeoutError,
  withOperationTimeout,
  withReadRetry
} from '../lib/operation-timeout.ts';
import { readSaarFileCore, type SaarReadResult } from '../application/saar-reader.ts';
import { throwIfSyncCancelled } from '../lib/sync-utils.ts';
import type { EvidenceHandle } from '../application/tracker-workflow-types.ts';
import { isPortableFile, portableFile, saarReadTimeoutMs } from './system-storage.ts';

export const zipFiles = (files: Record<string, Uint8Array>) =>
  withOperationTimeout(
    () =>
      new Promise<Uint8Array>((resolve, reject) =>
        zip(files, { level: 1 }, (error, data) => (error ? reject(error) : resolve(data)))
      ),
    {
      timeoutMs: 120000,
      message: 'ZIP creation did not finish within two minutes. No source file was removed.'
    }
  );
export const extractPdfText = async (
  bytes: Uint8Array,
  maxPages = 15,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
) => (await import('../lib/pdf-text.ts')).extractPdfText(bytes, maxPages, options);
export const readSaarFormFields = async (bytes: Uint8Array) =>
  (await import('../application/pdf-check-client.ts')).readSaarFieldsOffThread(bytes);
export async function readSaar(
  handle?: EvidenceHandle,
  signal?: AbortSignal,
  recoverOfficialEmailFromText = true
): Promise<SaarReadResult> {
  if (!handle)
    return {
      email: '',
      error: 'The SAAR file could not be opened.',
      emailRecoveryAttempted: recoverOfficialEmailFromText
    };
  try {
    return await withReadRetry(
      async operationSignal => {
        throwIfSyncCancelled(operationSignal);
        const file = await evidenceFile(handle, operationSignal);
        throwIfSyncCancelled(operationSignal);
        return await readSaarFileCore(file, recoverOfficialEmailFromText, operationSignal);
      },
      {
        timeoutMs: saarReadTimeoutMs,
        retryTimeoutMs: 60000,
        signal,
        message: 'The SAAR could not be read within 30 seconds.',
        retryMessage: 'The SAAR could not be read after one isolated retry within 60 seconds.'
      }
    );
  } catch (error) {
    throwIfSyncCancelled(signal);
    return {
      email: '',
      error:
        error instanceof OperationTimeoutError
          ? error.message
          : 'The SAAR file could not be opened.',
      emailRecoveryAttempted: recoverOfficialEmailFromText
    };
  }
}
export function saarAccountDate(read: SaarReadResult) {
  const value =
    read.disabledBySigned && read.disabledDate
      ? read.disabledDate
      : read.createdBySigned && read.createdDate
        ? read.createdDate
        : undefined;
  if (!value) return;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}
export async function evidenceFile(ref: EvidenceHandle, signal?: AbortSignal) {
  throwIfSyncCancelled(signal);
  const file = isPortableFile(ref) ? await portableFile(ref, signal) : await ref.handle.getFile();
  throwIfSyncCancelled(signal);
  return file;
}
export async function readEvidencePayload(
  ref: EvidenceHandle,
  signal?: AbortSignal,
  timeoutMs = 30000,
  label = 'The evidence file'
) {
  return withReadRetry(
    async operationSignal => {
      throwIfSyncCancelled(operationSignal);
      const file = await evidenceFile(ref, operationSignal),
        bytes = new Uint8Array(await file.arrayBuffer());
      throwIfSyncCancelled(operationSignal);
      return { file, bytes };
    },
    {
      timeoutMs,
      retryTimeoutMs: Math.min(timeoutMs * 2, 120000),
      signal,
      message: `${label} could not be read within ${Math.ceil(timeoutMs / 1000)} seconds.`,
      retryMessage: `${label} could not be read after one isolated retry within ${Math.ceil(Math.min(timeoutMs * 2, 120000) / 1000)} seconds.`
    }
  );
}
export async function hashEvidenceContainer(
  ref: EvidenceHandle,
  filename: string,
  signal?: AbortSignal
) {
  const { bytes } = await readEvidencePayload(ref, signal, 30000, filename);
  return sha256Bytes(bytes);
}
export async function hashEvidencePdf(ref: EvidenceHandle, filename: string, signal?: AbortSignal) {
  const { bytes } = await readEvidencePayload(ref, signal, 30000, filename),
    inspected = inspectEvidenceBytes(filename, bytes);
  return sha256Bytes(inspected.pdfBytes);
}
