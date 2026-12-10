import './dom.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fireEvent, screen, within } from '@testing-library/react';

// Add User on the whole page.
const harness = await import('./page-harness.ts');
const { button, closePage, directoryRows, holdSaarReads, openMappedPage, saarPdf, settle, until } =
  harness;

afterEach(closePage);

test('what the operator types while the SAAR is being read is kept when the read fills in the form', async () => {
  await openMappedPage();
  fireEvent.click(button(/Add User/, document.getElementById('user-directory')!));
  await until(() => screen.queryAllByLabelText('Last Name').length > 0, 'Add User');
  const form = screen.getAllByRole('dialog', { name: 'Add User' })[0] as unknown as HTMLElement;
  const field = (label: string) =>
    [...form.querySelectorAll('label')]
      .find(item => item.textContent?.startsWith(label))
      ?.querySelector('input, select, textarea') as HTMLInputElement;
  const type = (label: string, value: string) =>
    fireEvent.change(field(label), { target: { value } });

  const release = holdSaarReads();
  fireEvent.drop(within(form).getByRole('group', { name: 'SAAR Upload' }), {
    dataTransfer: {
      files: [
        new File([saarPdf('jacob.brown@example.test')], 'Brown_Jacob_(LM)_GEN_SAAR_24AUG2026.pdf')
      ]
    }
  });
  await until(() => !!form.querySelector('.saar-prefill.reading'), 'the SAAR read to start');
  type('Middle Initial', 'Q');
  type('Affiliated Organization(s)', 'Navy');
  await settle();
  release();
  await until(() => !!form.querySelector('.saar-prefill.ready'), 'the SAAR to be read');
  assert.equal(field('Last Name').value, 'Brown', 'the SAAR fills in what it has');
  assert.equal(field('Middle Initial').value, 'Q', 'and keeps what was typed');

  fireEvent.click(within(form).getByLabelText(/Override Missing Supporting Evidence/));
  type('Override Justification', 'Training records are on order.');
  const add = within(form)
    .getAllByRole('button', { name: 'Add User' })
    .find(control => control.className.includes('primary')) as unknown as HTMLButtonElement;
  await until(() => !add.disabled, 'Add User to be ready');
  fireEvent.click(add);
  await until(() => directoryRows().length === 1, 'the user to be added');
  assert.match(directoryRows()[0], /^Brown, Jacob Q/);
  if (!screen.queryAllByLabelText('Affiliated Organization Filter').length)
    fireEvent.click(button('More Filters'));
  const affiliations = [
    ...(screen.getByLabelText('Affiliated Organization Filter') as unknown as HTMLSelectElement)
      .options
  ].map(option => option.value);
  assert.ok(affiliations.includes('Navy'), 'the typed affiliation was saved with the user');
});
