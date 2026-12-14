'use client';

/** Where first-time setup stands: 1 add a system, 2 map its folder, 3 add users. */
export type SetupStep = 1 | 2 | 3;

/**
 * First-run guide shown in place of the dashboard until the selected system is mapped and has users. Each step names
 * what to do and has its own button, so a new operator does not have to find Manage Systems in a menu.
 */
export function SetupSteps({
  step,
  canWrite,
  systemName,
  busy,
  onAddSystem,
  onMap,
  onAddUser,
  onSync
}: {
  step: SetupStep;
  canWrite: boolean;
  systemName?: string;
  busy: boolean;
  onAddSystem: () => void;
  onMap: () => void;
  onAddUser: () => void;
  onSync: () => void;
}) {
  const state = (n: SetupStep) => (n < step ? 'done' : n === step ? 'current' : 'later');
  if (!canWrite)
    return (
      <section className="setup-steps" aria-labelledby="setup-title">
        <h2 id="setup-title">Open an information system</h2>
        <p>
          Read-Only Access opens a system that has already been set up. Choose its folder on the
          shared drive to look up users and their status.
        </p>
        <button type="button" className="primary" disabled={busy} onClick={onMap}>
          Map Existing System Folder
        </button>
      </section>
    );
  return (
    <section className="setup-steps" aria-labelledby="setup-title">
      <h2 id="setup-title">Set up A.U.D.I.T.</h2>
      <ol>
        <li className={state(1)} aria-current={step === 1 ? 'step' : undefined}>
          <div>
            <strong>Add your information system</strong>
            <p>
              {step > 1 && systemName
                ? `${systemName} is added.`
                : 'Give it a name and type. If another computer already set it up, map its folder instead.'}
            </p>
          </div>
          {step === 1 && (
            <span className="setup-actions">
              <button type="button" className="primary" disabled={busy} onClick={onAddSystem}>
                Add a System
              </button>
              <button type="button" disabled={busy} onClick={onMap}>
                Map an Existing Folder
              </button>
            </span>
          )}
        </li>
        <li className={state(2)} aria-current={step === 2 ? 'step' : undefined}>
          <div>
            <strong>Map the system&apos;s folder</strong>
            <p>Choose the shared folder where this system&apos;s records and evidence are kept.</p>
          </div>
          {step === 2 && (
            <span className="setup-actions">
              <button type="button" className="primary" disabled={busy} onClick={onMap}>
                Choose the Folder
              </button>
            </span>
          )}
        </li>
        <li className={state(3)} aria-current={step === 3 ? 'step' : undefined}>
          <div>
            <strong>Add users</strong>
            <p>
              Add a user from their SAAR, or run Sync to read the evidence already in the
              organization folders.
            </p>
          </div>
          {step === 3 && (
            <span className="setup-actions">
              <button type="button" className="primary" disabled={busy} onClick={onAddUser}>
                Add User
              </button>
              <button type="button" disabled={busy} onClick={onSync}>
                Run Sync
              </button>
            </span>
          )}
        </li>
      </ol>
    </section>
  );
}
