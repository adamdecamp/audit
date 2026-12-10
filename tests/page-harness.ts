import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryDirectory, asDirectoryHandle } from './memory-directory.ts';

/**
 * The whole A.U.D.I.T. page (app/page.tsx), rendered in a jsdom page the way a browser without the portable launcher
 * runs it: the operator picks a system folder with the File System Access picker, which here returns an in-memory
 * folder. Import tests/dom.ts first. Each test starts a fresh page with `openPage`; `closePage` (run it after each
 * test) unmounts it and clears what the page keeps between sessions in this window.
 */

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
