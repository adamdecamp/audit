'use client';

import { roleLabelFor } from '../domain/user-requirements.ts';

const roleOrder = ['General', 'Privileged'] as const;

/**
 * The Access Roles as one checkbox each, named the way the system names them. A multiple-select list needed
 * Ctrl+click to choose both roles, which few operators know.
 */
export function RoleCheckboxes({
  legend = 'Access Roles',
  roles,
  systemId,
  onChange
}: {
  legend?: string;
  roles: readonly string[];
  systemId: string;
  onChange: (roles: string[]) => void;
}) {
  return (
    <fieldset className="role-checkboxes">
      <legend>{legend}</legend>
      {roleOrder.map(role => (
        <label key={role}>
          <input
            type="checkbox"
            checked={roles.includes(role)}
            onChange={event =>
              onChange(
                roleOrder.filter(item =>
                  item === role ? event.target.checked : roles.includes(item)
                )
              )
            }
          />
          {roleLabelFor(role, systemId)}
        </label>
      ))}
    </fieldset>
  );
}
