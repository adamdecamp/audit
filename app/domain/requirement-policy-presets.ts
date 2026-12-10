/**
 * Starting points for a system's evidence requirements under Department of Energy (DOE) and National Nuclear Security
 * Administration (NNSA) programs. An operator picks one in the requirement editor and adjusts it before saving; nothing
 * applies on its own, and a saved system keeps exactly the policy it was saved with.
 *
 * DOE O 205.1D (2024) requires initial and annual cybersecurity awareness training for every user and role-based
 * training for privileged roles, and leaves rules of behavior to each site. DOE O 470.7 (2026) requires a signed SF 312
 * before access to classified information and periodic security briefings for cleared people, which sites run yearly.
 * Sites set the actual forms and periods, so each preset reuses the built-in types where a DOE requirement fills the
 * same role (files already named for them keep being recognized) and only shows them under DOE names.
 */
import type { RequirementPolicy } from './requirement-policy.ts';

export type RequirementPolicyPreset = {
  id: 'doe' | 'nnsa';
  /** What the editor lists the preset as. */
  name: string;
  policy: RequirementPolicy;
};

const doeRequirements: RequirementPolicy['requirements'] = [
  { kind: 'SAAR', audience: 'All Users' },
  { kind: 'DoD Cyber Cert', audience: 'All Users', renewalMonths: 12 },
  { kind: 'User Agreement', audience: 'All Users', renewalMonths: 12 },
  { kind: 'Privileged User Training Cert', audience: 'Privileged Users', renewalMonths: 12 }
];
const doeTypeLabels: NonNullable<RequirementPolicy['typeLabels']> = [
  { kind: 'SAAR', label: 'Access Request' },
  { kind: 'DoD Cyber Cert', label: 'Cyber Awareness Training' },
  { kind: 'User Agreement', label: 'Rules of Behavior' },
  { kind: 'Privileged User Training Cert', label: 'Role-Based Training' }
];
const doeInstructions = [
  {
    kind: 'DoD Cyber Cert',
    text: "Please complete your site's annual cybersecurity awareness training."
  },
  {
    kind: 'User Agreement',
    text: "Please read and sign this system's Rules of Behavior."
  },
  {
    kind: 'Privileged User Training Cert',
    text: "Please complete the role-based cybersecurity training your site requires for this system's privileged users."
  }
];

export const doeRequirementPolicy: RequirementPolicy = {
  requirements: doeRequirements,
  noticeWording: { instructions: doeInstructions },
  typeLabels: doeTypeLabels
};

/** The DOE preset plus what classified access adds: the SF 312 nondisclosure agreement and the yearly security refresher. */
export const nnsaRequirementPolicy: RequirementPolicy = {
  requirements: [
    ...doeRequirements,
    { kind: 'SF 312 Nondisclosure', audience: 'All Users' },
    { kind: 'Security Refresher Briefing', audience: 'All Users', renewalMonths: 12 }
  ],
  customTypes: [
    { name: 'SF 312 Nondisclosure', code: 'SF312' },
    { name: 'Security Refresher Briefing', code: 'Security_Refresher' }
  ],
  noticeWording: {
    instructions: [
      ...doeInstructions,
      {
        kind: 'SF 312 Nondisclosure',
        text: 'Please send us a copy of your signed SF 312, Classified Information Nondisclosure Agreement.'
      },
      {
        kind: 'Security Refresher Briefing',
        text: "Please complete your site's annual security refresher briefing."
      }
    ]
  },
  typeLabels: doeTypeLabels
};

export const requirementPolicyPresets: readonly RequirementPolicyPreset[] = [
  { id: 'doe', name: 'DOE Unclassified System', policy: doeRequirementPolicy },
  { id: 'nnsa', name: 'NNSA or DOE Classified System', policy: nnsaRequirementPolicy }
];
