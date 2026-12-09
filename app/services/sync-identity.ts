import { identityKey } from '../lib/filename-utils.ts';
import { oneLineText as oneLine } from '../lib/error-utils.ts';

/** The key a Sync uses for one person in one organization: name identity plus the upper-case organization. */
export function identityOrganizationKey(last: string, first: string, organization: string) {
  return `${identityKey(last, first)}\u0000${oneLine(organization).toUpperCase()}`;
}
