import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';

/**
 * The whole A.U.D.I.T. page (app/page.tsx), rendered in a jsdom page the way a browser without the portable launcher
 * runs it: the operator picks a system folder with the File System Access picker, which here returns an in-memory
 * folder. Import tests/dom.ts first. Each test starts a fresh page with `openPage`; `closePage` (run it after each
 * test) unmounts it and clears what the page keeps between sessions in this window.
 */

const { runPdfCheck } = await import('../app/application/pdf-check-handler.ts');

/**
 * The page reads a SAAR's form fields in a background PDF worker, and pdf.js does not run in Node. This stand-in worker
 * answers the form-field read from a `%saar-email:` comment in the test PDF and runs every other check for real.
 */
class PdfWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { preventDefault(): void }) => void) | null = null;
  postMessage(request: { id: number; op: string; bytes: Uint8Array }) {
    void (async () => {
      const { id, ...work } = request;
      try {
        if (work.op === 'saar-fields') await saarReadsReleased;
        const value =
          work.op === 'saar-fields'
            ? saarFormFields(work.bytes)
            : await runPdfCheck(work as Parameters<typeof runPdfCheck>[0]);
        this.onmessage?.({ data: { id, ok: true, value } });
      } catch (error) {
        const { name, message } = error as Error;
        this.onmessage?.({ data: { id, ok: false, name, message } });
      }
    })();
  }
  terminate() {}
}
let saarReadsReleased: Promise<void> = Promise.resolve();
/** Holds every SAAR form read until the returned function is called, as a slow read would. */
export function holdSaarReads() {
  let release = () => {};
  saarReadsReleased = new Promise(resolve => (release = resolve));
  return () => {
    release();
    saarReadsReleased = Promise.resolve();
  };
}
function saarFormFields(bytes: Uint8Array) {
  const email = /%saar-email:(\S+)/.exec(new TextDecoder().decode(bytes))?.[1];
  return email ? { fillable: true, format: 'AcroForm', email } : { fillable: false };
}
(globalThis as unknown as { Worker: unknown }).Worker = PdfWorker;
// Idle workers are closed after a minute. That timer, like the page's other long timers, must not keep the test
// process running once the tests are done.
const startTimer = globalThis.setTimeout;
globalThis.setTimeout = ((run: () => void, delay?: number, ...rest: unknown[]) => {
  const timer = startTimer(run, delay, ...rest);
  if ((delay ?? 0) >= 30000) (timer as unknown as { unref?: () => void }).unref?.();
  return timer;
}) as typeof setTimeout;

export const { default: Home } = await import('../app/page.tsx');
const { systemRoots } = await import('../app/services/storage-session.ts');

type PageWindow = Record<string, unknown> & {
  showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
};
const page = window as unknown as PageWindow;
// No launcher answers in a browser; a request the page makes anyway finds nothing.
globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
// The page's storage and hashing work finishes outside React's act(); `until` waits for it, so React's reminder
// about updates outside act() is only noise here.
const reportError = console.error;
console.error = (...parts: unknown[]) => {
  if (typeof parts[0] === 'string' && parts[0].includes('not wrapped in act(')) return;
  reportError(...parts);
};
const windowDefaults = new Set(Object.keys(page));

/** Waits in real time for the page's storage and hashing work, which runs off React's schedule. */
export async function until(ready: () => boolean, what = 'the page') {
  for (let tries = 0; tries < 600 && !ready(); tries++)
    await act(async () => await new Promise(resolve => setTimeout(resolve, 5)));
  if (!ready()) throw new Error(`Timed out waiting for ${what}.`);
}
/** Lets the page's pending effects and storage work run. */
export async function settle() {
  for (let turn = 0; turn < 4; turn++)
    await act(async () => await new Promise(resolve => setTimeout(resolve, 5)));
}

export const button = (name: string | RegExp, scope: HTMLElement = document.body) =>
  within(scope).getByRole('button', { name }) as unknown as HTMLButtonElement;
const dialog = (name: string | RegExp) => screen.queryAllByRole('dialog', { name })[0];

/** Renders a fresh page. It opens on the access choice. */
export async function openPage() {
  // Closing a window with unsaved choices asks to discard them; jsdom has no confirm(), so the operator agrees.
  window.confirm = () => true;
  render(h(Home));
  await until(() => !!dialog('Choose Your Access'), 'the access choice');
}

export async function closePage() {
  cleanup();
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('style');
  localStorage.clear();
  systemRoots().clear();
  for (const key of Object.keys(page)) if (!windowDefaults.has(key)) delete page[key];
}

export async function chooseAccess(mode: 'Full Access' | 'Read-Only Access') {
  fireEvent.click(button(new RegExp(`^${mode}`), dialog('Choose Your Access')));
  await until(() => !dialog('Choose Your Access'), 'the access choice to close');
}

/** Adds a system in Manage Systems and closes the window. */
export async function addSystem(name: string, type = 'GSS', organization = 'LM') {
  fireEvent.click(button('Manage Systems'));
  await until(() => screen.queryAllByLabelText('System Name').length > 0, 'Manage Systems');
  fireEvent.change(screen.getByLabelText('System Name'), { target: { value: name } });
  fireEvent.change(screen.getByLabelText('System Type'), { target: { value: type } });
  fireEvent.change(screen.getByLabelText('System Organization'), {
    target: { value: organization }
  });
  fireEvent.click(button('Add System'));
  fireEvent.keyDown(document, { key: 'Escape' });
  await until(() => !dialog('Manage Information Systems'));
}

/** Maps `folder` as the selected system's folder and closes the last-logon notice that follows. */
export async function mapFolder(folder = new MemoryDirectory('ATLAS')) {
  page.showDirectoryPicker = async () => asDirectoryHandle(folder);
  fireEvent.click(button('Map System Folder'));
  await until(
    () => !!document.querySelector('[aria-labelledby="last-logon-title"]'),
    'the folder to map'
  );
  fireEvent.click(button('Continue'));
  await settle();
  return folder;
}

/** A Full Access page with one mapped system, Atlas, and no users. */
export async function openMappedPage(folder = new MemoryDirectory('ATLAS')) {
  await openPage();
  await chooseAccess('Full Access');
  await addSystem('Atlas');
  return mapFolder(folder);
}

/** A minimal PDF whose SAAR form gives `email` as the Official Email. */
export const saarPdf = (email: string) =>
  `%PDF-1.4\n%saar-email:${email}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`;

/**
 * Adds a General user through Add User with a SAAR named the way the Document Renamer names it; the other
 * requirements are left Missing through the override.
 */
export async function addUser(user: {
  last: string;
  first: string;
  organization?: string;
  affiliated?: string;
  email?: string;
  /** Supporting evidence to upload with the SAAR, as filenames by upload label, such as 'DoD Cyber Cert'. */
  supporting?: Record<string, string>;
}) {
  const organization = user.organization ?? 'LM',
    email = user.email ?? `${user.first}.${user.last}@example.test`.toLowerCase();
  fireEvent.click(button(/Add User/, document.getElementById('user-directory')!));
  await until(() => screen.queryAllByLabelText('Last Name').length > 0, 'Add User');
  const form = screen.getAllByRole('dialog', { name: 'Add User' })[0];
  // A label also holds its hint text, so match the field by how its label starts.
  const field = (label: string) => {
    const found = [...form.querySelectorAll('label')].find(item =>
      item.textContent?.startsWith(label)
    );
    const control = found?.querySelector('input, select, textarea');
    if (!control) throw new Error(`Add User has no field labeled ${label}.`);
    return control;
  };
  const type = (label: string, value: string) =>
    fireEvent.change(field(label), { target: { value } });
  fireEvent.drop(within(form).getByRole('group', { name: 'SAAR Upload' }), {
    dataTransfer: {
      files: [
        new File(
          [saarPdf(email)],
          `${user.last}_${user.first}_(${organization})_GEN_SAAR_24AUG2026.pdf`
        )
      ]
    }
  });
  // Reading the SAAR fills in the form from the file, replacing what is typed before it finishes.
  await until(() => {
    const prefill = form.querySelector('.saar-prefill');
    return !!prefill && !prefill.classList.contains('reading');
  }, 'the SAAR to be read');
  type('Last Name', user.last);
  type('First Name', user.first);
  type('Storage Organization', organization);
  if (user.affiliated) type('Affiliated Organization(s)', user.affiliated);
  for (const [kind, filename] of Object.entries(user.supporting ?? {})) {
    const box = within(form).getByRole('group', { name: `${kind} Upload` });
    fireEvent.drop(box, { dataTransfer: { files: [new File([saarPdf(email)], filename)] } });
    await until(() => /Document Renamer validated/.test(box.textContent ?? ''), `the ${kind} file`);
  }
  fireEvent.click(within(form).getByLabelText(/Override Missing Supporting Evidence/));
  type('Override Justification', 'Training records are on order.');
  const add = within(form)
    .getAllByRole('button', { name: 'Add User' })
    .find(control => control.className.includes('primary')) as unknown as HTMLButtonElement;
  await until(() => !add.disabled, 'Add User to be ready');
  fireEvent.click(add);
  await until(() => screen.queryAllByLabelText('Last Name').length === 0, 'the user to be added');
  await settle();
}

/** The User Directory's rows, by their first cell. */
export const directoryRows = () =>
  [...document.querySelectorAll('#user-directory tbody tr')].map(
    row => row.querySelector('td')?.textContent ?? ''
  );
