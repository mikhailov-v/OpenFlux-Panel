// What each page reads and how often: pure functions, tested without a page.
import { expect, test } from '@playwright/test';
import { pollDelay, readPlan } from '../src/state/reads';

test('the node list reads nodes with its filters, jobs and setup on a visit', () => {
  const plan = readPlan('/nodes', { q: 'дом', status: 'failed' }, false, false);
  expect(plan.nodes).toMatch(/^\/api\/nodes\?/);
  expect(new URLSearchParams(plan.nodes!.split('?')[1]).get('q')).toBe('дом');
  expect(plan).toMatchObject({ jobs: '/api/jobs', accounts: undefined, deleted: false, setup: true });
  expect(plan.table).toBeUndefined();
});

test('a poll of the node list skips job history unless a job is in progress', () => {
  expect(readPlan('/nodes', {}, true, false).jobs).toBeUndefined();
  expect(readPlan('/nodes', {}, true, true).jobs).toBe('/api/jobs');
});

test('a node page also reads deleted nodes, without list filters', () => {
  expect(readPlan('/nodes/abc', {}, false, false)).toMatchObject({
    nodes: '/api/nodes',
    deleted: true,
    setup: true,
  });
});

test('the action history reads its table page every time', () => {
  const plan = readPlan('/actions', { page: '3', size: '50' }, true, false);
  expect(plan.table).toMatchObject({ kind: 'jobs', query: { page: 3, size: 50 } });
  expect(plan.jobs).toMatch(/^\/api\/jobs\?.*page=3/);
  expect(plan.nodes).toBeUndefined();
});

test('accounts read the table on the list and the plain list on an account page', () => {
  expect(readPlan('/accounts', {}, false, false).table?.kind).toBe('accounts');
  expect(readPlan('/accounts', {}, false, false).accounts).toMatch(/^\/api\/accounts\?/);
  expect(readPlan('/accounts/a1', {}, false, false)).toMatchObject({ accounts: '/api/accounts', table: undefined });
});

test('the device page reads accounts for the first-run checklist on a visit, never nodes', () => {
  expect(readPlan('/device', {}, false, false)).toMatchObject({ accounts: '/api/accounts', nodes: undefined });
  expect(readPlan('/device', {}, true, true)).toMatchObject({ accounts: undefined, jobs: '/api/jobs' });
});

test('settings read nothing', () => {
  expect(readPlan('/settings', {}, false, false)).toMatchObject({
    accounts: undefined,
    jobs: undefined,
    nodes: undefined,
    deleted: false,
    setup: false,
  });
});

test('polling is fast while something runs, slow on node pages, and off elsewhere', () => {
  expect(pollDelay('/nodes', false)).toBe(10000);
  expect(pollDelay('/nodes/abc', false)).toBe(10000);
  expect(pollDelay('/actions', false)).toBe(10000);
  expect(pollDelay('/device', false)).toBeNull();
  expect(pollDelay('/device', true)).toBe(5000);
  expect(pollDelay('/accounts/a1', true)).toBe(5000);
  expect(pollDelay('/settings', true)).toBeNull();
});
