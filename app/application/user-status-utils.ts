import type { ComplianceStatus } from './compliance-report.ts';
import {
  evidenceDaysOverdue,
  evidenceDaysToDue,
  evidenceDaysUntilDue,
  requirementDueDate,
  evidenceStatusAt
} from '../domain/compliance-rules.ts';
import { complianceTimeZoneFor } from '../lib/compliance-time-zone.ts';
import { acceptsEvidenceExtension } from './evidence-validation.ts';
import {
  canonicalArtifactKind,
  disabledSaarFilename,
  evidenceDateIsInFuture,
  filenameMatchesKind,
  parseDate
} from '../lib/filename-utils.ts';
import type { UserRecord } from '../domain/tracker-models.ts';
import {
  requiredKindsForUser,
  requirementPolicyFor,
  requirementPolicyGeneration
} from '../domain/user-requirements.ts';
import { activeComplianceException } from './workflow-utils.ts';

/** Newest evidence of `kind` by filename date. Future-dated files (typos such as 2099) never count. */
export function newestMatch<T>(
  items: T[],
  kind: string,
  nameOf: (item: T) => string,
  now = new Date(),
  systemId?: string
) {
  let match: T | undefined,
    newest = -Infinity;
  for (const item of items) {
    const name = nameOf(item);
    if (!filenameMatchesKind(name, kind, systemId)) continue;
    const date = parseDate(name),
      time = date?.getTime();
    if (date && time !== undefined && !evidenceDateIsInFuture(date, now) && time > newest) {
      match = item;
      newest = time;
    }
  }
  return match;
}
export function newestArtifactFor(user: UserRecord, kind: string, asOf = new Date()) {
  return newestMatch(
    user.artifacts.filter(
      artifact =>
        canonicalArtifactKind(artifact.kind) === kind &&
        acceptsEvidenceExtension(artifact.filename) &&
        (kind !== 'SAAR' || user.disabled || !disabledSaarFilename(artifact.filename))
    ),
    kind,
    artifact => artifact.filename,
    asOf,
    user.systemId
  );
}
/**
 * The filename date of the user's newest evidence of `kind`, which decides the requirement's status. The answer
 * depends only on the user's evidence and disabled flag, the evidence types of the user's system, and the UTC day of
 * asOf (future dates are judged by day). It is cached per user and reused only while a snapshot of every one of those
 * inputs, down to each file's name and kind, still matches, so a record changed in any way is always judged again.
 */
export function evidenceDateFor(
  user: UserRecord,
  kind: string,
  asOf = new Date()
): Date | undefined {
  const day = Math.floor(asOf.getTime() / 86_400_000),
    inputs = evidenceInputs(user);
  let entry = evidenceDateCache.get(user);
  if (!entry || entry.day !== day || !sameInputs(entry.inputs, inputs)) {
    entry = { day, inputs, dates: new Map() };
    evidenceDateCache.set(user, entry);
  }
  if (entry.dates.has(kind)) {
    const cached = entry.dates.get(kind);
    return cached === undefined ? undefined : new Date(cached);
  }
  const artifact = newestArtifactFor(user, kind, asOf),
    date = artifact ? parseDate(artifact.filename) : undefined;
  entry.dates.set(kind, date?.getTime());
  return date;
}
type EvidenceDateEntry = {
  day: number;
  inputs: unknown[];
  dates: Map<string, number | undefined>;
};
const evidenceDateCache = new WeakMap<UserRecord, EvidenceDateEntry>();
function evidenceInputs(user: UserRecord) {
  const inputs: unknown[] = [
    user.disabled,
    user.systemId,
    requirementPolicyGeneration(),
    user.artifacts.length
  ];
  for (const artifact of user.artifacts) inputs.push(artifact, artifact.kind, artifact.filename);
  return inputs;
}
function sameInputs(left: unknown[], right: unknown[]) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
}
/** Due dates follow the time zone recorded on the user's information system. */
const zoneFor = (user: UserRecord) => complianceTimeZoneFor(user.systemId);
/** Renewal periods follow the evidence requirements recorded on the user's information system. */
const policyOf = (user: UserRecord) => requirementPolicyFor(user.systemId);
export function statusFor(user: UserRecord, kind: string, asOf = new Date()): ComplianceStatus {
  const date = evidenceDateFor(user, kind, asOf);
  return date ? evidenceStatusAt(kind, date, asOf, zoneFor(user), policyOf(user)) : 'Missing';
}
export function daysOverdueFor(user: UserRecord, kind: string, asOf: Date) {
  const date = evidenceDateFor(user, kind, asOf);
  return date ? evidenceDaysOverdue(kind, date, asOf, zoneFor(user), policyOf(user)) : 0;
}
export function daysUntilDueFor(user: UserRecord, kind: string, asOf: Date) {
  const date = evidenceDateFor(user, kind, asOf);
  return date ? evidenceDaysUntilDue(kind, date, asOf, zoneFor(user), policyOf(user)) : undefined;
}
export function daysToDueFor(user: UserRecord, kind: string, asOf: Date) {
  const date = evidenceDateFor(user, kind, asOf);
  return date ? evidenceDaysToDue(kind, date, asOf, zoneFor(user), policyOf(user)) : undefined;
}
/** The day the user's newest evidence of `kind` falls due (a UTC date), or undefined when it never renews. */
export function dueDateFor(user: UserRecord, kind: string, asOf: Date) {
  const date = evidenceDateFor(user, kind, asOf);
  return date ? requirementDueDate(kind, date, policyOf(user)) : undefined;
}
export function isDueWithin30Days(user: UserRecord, kind: string, asOf = new Date()) {
  return (
    statusFor(user, kind, asOf) === 'Current' && daysUntilDueFor(user, kind, asOf) !== undefined
  );
}
export function directoryStatusFor(user: UserRecord, kind: string, asOf: Date) {
  return isDueWithin30Days(user, kind, asOf) ? 'Due Within 30 Days' : statusFor(user, kind, asOf);
}
export const exceptionFor = (user: UserRecord, kind: string, asOf = new Date()) =>
  activeComplianceException(user.exceptions, kind, asOf, zoneFor(user));
export const needsElevatedRole = (roles: string[]) => roles.includes('Privileged');
export const requiredKinds = (user: UserRecord) => requiredKindsForUser(user);
