import './dom.ts';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { UserRecord } from '../app/domain/tracker-models.ts';

// The dashboard's Compliance Trend chart, rendered in a jsdom page: the months it shows, the weeks it steps through,
// collapsing to its headline, and its width following its panel.

const { ComplianceTrendChart, trendCollapsedStorageKey } =
  await import('../app/components/ComplianceTrendChart.tsx');

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  localStorage.clear();
});

const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const ames = {
  id: 'ames',
  systemId: 's1',
  organization: 'GOV',
  affiliatedOrganizations: [],
  last: 'Ames',
  first: 'Pat',
  middle: '',
  email: 'ames@example.test',
  disabled: false,
  roles: ['General'],
  privilegedUsernames: [],
  privilegedTypes: [],
  artifacts: [],
  complianceLog: [
    { on: daysAgo(70), compliant: true },
    { on: daysAgo(35), compliant: false }
  ]
} as unknown as UserRecord;

const settle = () => act(async () => await new Promise(resolve => setTimeout(resolve, 0)));
const chart = () => screen.getByRole('slider') as unknown as SVGSVGElement;
const readout = () => document.querySelector('.compliance-trend-readout')?.textContent ?? '';
const months = () =>
  within(screen.getByRole('group', { name: 'Months Shown' }))
    .getAllByRole('button')
    .map(button => `${button.textContent}:${button.getAttribute('aria-pressed')}`);

test('the chart shows 6 months by default and switches to the months chosen', async () => {
  render(h(ComplianceTrendChart, { users: [ames], filtered: false }));
  await settle();
  assert.deepEqual(months(), [
    '3 Months:false',
    '6 Months:true',
    '9 Months:false',
    '12 Months:false'
  ]);
  fireEvent.click(screen.getByRole('button', { name: '3 Months' }));
  assert.deepEqual(months(), [
    '3 Months:true',
    '6 Months:false',
    '9 Months:false',
    '12 Months:false'
  ]);
  assert.match(chart().getAttribute('aria-label') ?? '', /over the last 3 months, by week/);
  const table = document.querySelector('details.compliance-trend-table')!;
  assert.equal(table.querySelector('summary')?.textContent, 'Show the Numbers');
  assert.ok(table.querySelectorAll('tbody tr').length >= 13, 'one row per week');
});

test('the arrow keys step through the weeks that have history', async () => {
  render(h(ComplianceTrendChart, { users: [ames], filtered: false }));
  await settle();
  const today = readout();
  assert.match(today, /: 0% compliant \(0 of 1 user\)$/);
  fireEvent.keyDown(chart(), { key: 'ArrowLeft' });
  assert.notEqual(readout(), today, 'one week earlier');
  for (let week = 0; week < 10; week++) fireEvent.keyDown(chart(), { key: 'ArrowLeft' });
  assert.match(readout(), /: 100% compliant \(1 of 1 user\)$/, 'back to when Ames was compliant');
});

test('Hide Chart collapses it to its headline and the choice is remembered', async () => {
  render(h(ComplianceTrendChart, { users: [ames], filtered: false }));
  await settle();
  const toggle = screen.getByRole('button', { name: 'Hide Chart' });
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.getAttribute('aria-controls'), 'compliance-trend-body');
  fireEvent.click(toggle);
  assert.equal(document.getElementById('compliance-trend-body')?.hidden, true);
  assert.equal(toggle.textContent, 'Show Chart');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(localStorage.getItem(trendCollapsedStorageKey), '1');
  cleanup();

  render(h(ComplianceTrendChart, { users: [ames], filtered: false }));
  await settle();
  assert.equal(document.getElementById('compliance-trend-body')?.hidden, true, 'still collapsed');
  fireEvent.click(screen.getByRole('button', { name: 'Show Chart' }));
  assert.equal(localStorage.getItem(trendCollapsedStorageKey), '0');
});

test('the drawing is short and wide, and narrows with its panel down to a floor', async () => {
  const observers: ((entries: { contentRect: { width: number } }[]) => void)[] = [];
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    constructor(callback: (entries: { contentRect: { width: number } }[]) => void) {
      observers.push(callback);
    }
    observe() {}
    disconnect() {}
  };
  try {
    render(h(ComplianceTrendChart, { users: [ames], filtered: false }));
    await settle();
    assert.equal(chart().getAttribute('viewBox'), '0 0 720 120');
    const labels = () => chart().querySelectorAll('text.trend-axis').length;
    fireEvent.click(screen.getByRole('button', { name: '12 Months' }));
    const wide = labels();
    act(() => observers[0]([{ contentRect: { width: 400 } }]));
    assert.equal(chart().getAttribute('viewBox'), '0 0 400 120');
    assert.ok(labels() < wide, 'fewer month labels in a narrow drawing');
    act(() => observers[0]([{ contentRect: { width: 200 } }]));
    assert.equal(chart().getAttribute('viewBox'), '0 0 320 120', 'never narrower than 320');
    act(() => observers[0]([{ contentRect: { width: 1600 } }]));
    assert.equal(chart().getAttribute('viewBox'), '0 0 720 120', 'never wider than 720');
  } finally {
    delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  }
});

test('an Organization Status File says the chart has no history', async () => {
  render(h(ComplianceTrendChart, { users: [ames], filtered: false, statusFile: true }));
  await settle();
  assert.match(
    document.body.textContent ?? '',
    /An Organization Status File holds today’s status only, so this chart has no history\./
  );
});

test('with less than two weeks of history the panel is one line, with no chart or month choices', async () => {
  const today = { ...ames, complianceLog: [{ on: daysAgo(0), compliant: true }] } as UserRecord;
  render(h(ComplianceTrendChart, { users: [today], filtered: false }));
  await settle();
  assert.ok(!screen.queryByRole('slider'), 'no chart');
  assert.ok(!screen.queryByRole('group', { name: 'Months Shown' }), 'no month choices');
  assert.match(document.body.textContent ?? '', /\d+% Compliant Today/);
  cleanup();
  render(h(ComplianceTrendChart, { users: [ames], filtered: false, statusFile: true }));
  await settle();
  assert.ok(!screen.queryByRole('slider'), 'an Organization Status File has no chart');
});
