import { identityFromFilename, organizationFrom } from './filename-utils.ts';
import type { SaarFormFields } from './saar-form-utils.ts';

const reservedIdentityTokens = new Set([
  'LAST',
  'FIRST',
  'ORG',
  'ORGANIZATION',
  'GEN',
  'PRIV',
  'SAAR',
  'DOD',
  'CYBER',
  'CERT',
  'USER',
  'AGREEMENT',
  'TRAINING',
  'MEMO',
  'TYPE'
]);
const placeholderOrganizations = new Set(['ORG', 'ORGANIZATION']);
const clean = (value?: string, max = 200) =>
  (value ?? '')
    .replace(/[\r\n\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);

// A name part with a digit in it is a form number or a date (DD2875_Lee_05DEC2026.pdf), never a person's name.
const nameLike = (part: string) =>
  !reservedIdentityTokens.has(part.toUpperCase()) && !/\d/.test(part);
function usableFilenameIdentity(filename: string) {
  const identity = identityFromFilename(filename);
  return identity && nameLike(identity.last) && nameLike(identity.first) ? identity : undefined;
}
const nameKey = (value?: string) => (value ?? '').toUpperCase().replace(/[^A-Z]+/g, '');
const fullName = (identity: { last: string; first: string }) =>
  `${clean(identity.last, 100)}, ${clean(identity.first, 100)}`;

function usableFilenameOrganization(filename: string) {
  const organization = organizationFrom(filename);
  return organization && !placeholderOrganizations.has(organization.toUpperCase())
    ? organization
    : undefined;
}

export function manualSaarPrefill(
  filename: string,
  fields: Partial<SaarFormFields>,
  embeddedFilename?: string
) {
  const filenames = [filename, embeddedFilename].filter(
    (value, index, items): value is string => !!value && items.indexOf(value) === index
  );
  const filenameIdentity = filenames.map(usableFilenameIdentity).find(Boolean),
    filenameOrganization = filenames.map(usableFilenameOrganization).find(Boolean);
  // The filename names the user first. When the SAAR's own form fields name someone else, the operator is told, so a
  // reused or mistyped filename is caught before the user is added.
  const formIdentity = fields.identity?.last && fields.identity.first ? fields.identity : undefined,
    identityConflict =
      filenameIdentity &&
      formIdentity &&
      (nameKey(filenameIdentity.last) !== nameKey(formIdentity.last) ||
        nameKey(filenameIdentity.first) !== nameKey(formIdentity.first))
        ? { filename: fullName(filenameIdentity), form: fullName(formIdentity) }
        : undefined,
    useFilenameIdentity = !!filenameIdentity,
    identity = useFilenameIdentity ? filenameIdentity : fields.identity,
    organization = filenameOrganization ?? fields.organization;
  return {
    last: clean(identity?.last, 100),
    first: clean(identity?.first, 100),
    middle: clean(fields.identity?.middle, 1),
    organization: clean(organization, 200),
    email: clean(fields.email, 254),
    identitySource: useFilenameIdentity ? 'filename' : fields.identity ? 'form' : undefined,
    identityConflict,
    organizationSource: filenameOrganization
      ? 'filename'
      : fields.organization
        ? 'form'
        : undefined,
    emailSource: fields.email ? 'form' : undefined
  } as const;
}
