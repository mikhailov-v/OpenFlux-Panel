import type { JobRecord } from '../../shared/models';
import { jobReply, jobsUrl } from './panel-list-fixture';
import { mockAccounts } from './accounts-fixture';
import { nodeListUrl, nodeListReply } from './node-list-fixture';
import { test, expect, type Page } from '@playwright/test';
import { mockDevice, readyEngine, readyMetrics } from './device-fixture';

async function fixture(page: Page) {
  await mockDevice(page);
  await mockAccounts(page);
  await page.route('**/api/nodes/deleted', (r) => nodeListReply(r, []));
  let jobs: Partial<JobRecord>[] = [],
    nodeCalls = 0,
    jobCalls = 0;
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route('**/api/logout', (r) => r.fulfill({ json: { ok: true } }));
  await page.route('**/api/yandex', (r) => r.fulfill({ json: { signed_in: false, busy: false, nodes: [] } }));
  await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
  await page.route(nodeListUrl, (r) => {
    nodeCalls++;
    return nodeListReply(r, []);
  });
  await page.route(jobsUrl, (r) => {
    jobCalls++;
    return jobReply(r, jobs);
  });
  return {
    get nodes() {
      return nodeCalls;
    },
    get jobs() {
      return jobCalls;
    },
    setJobs(value: Partial<JobRecord>[]) {
      jobs = value;
    },
  };
}
async function settle(page: Page) {
  await page.waitForTimeout(100);
}

test('idle accounts and unknown routes do not poll jobs or nodes', async ({ page }) => {
  const calls = await fixture(page);
  await page.clock.install();
  for (const path of ['/accounts', '/unknown']) {
    await page.goto(path);
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toBeVisible();
    await settle(page);
    const before = calls.jobs;
    await page.clock.runFor(30000);
    await settle(page);
    expect(calls.jobs).toBe(before);
    expect(calls.nodes).toBe(0);
  }
});

test('Nodes polls nodes, Device never requests nodes, Actions uses targets from its job page', async ({ page }) => {
  const calls = await fixture(page);
  await page.clock.install();
  for (const path of ['/nodes', '/device', '/actions']) {
    await page.goto(path);
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toBeVisible();
    await settle(page);
    const before = { nodes: calls.nodes, jobs: calls.jobs };
    if (path === '/device') expect(before.nodes).toBe(2); // Only entry + polling on /nodes.
    await page.clock.runFor(10001);
    await settle(page);
    expect(calls.nodes).toBe(before.nodes + (path === '/nodes' ? 1 : 0));
    expect(calls.jobs).toBe(before.jobs + (path === '/actions' ? 1 : 0));
  }
});

test('direct Device entry, polling, expanded controls and device actions never request nodes', async ({ page }) => {
  const calls = await fixture(page),
    a = 'a'.repeat(32),
    b = 'b'.repeat(32);
  await page.clock.install();
  let submitted = 0;
  const nodes = [
    { id: a, name: 'Другая версия', engine_version: 'v0.17.0', lifecycle: 'ready', blocked: false },
    { id: b, name: 'Заблокированная', engine_version: 'v0.17.0', lifecycle: 'ready', blocked: true },
  ];
  await page.route('**/api/metrics', (r) =>
    r.fulfill({ json: { ...readyMetrics, nodes, services: [{ node_id: a, memory_bytes: 1048576, cpu_percent: 1 }] } }),
  );
  await page.route('**/api/watchdog', (r) =>
    r.fulfill({ json: { enabled: true, nodes: { [a]: { status: 'healthy', restarts: 0 } } } }),
  );
  await page.route('**/api/engines', (r) => r.fulfill({ json: { ...readyEngine, installed: [] } }));
  await page.route('**/api/jobs', (r) =>
    r.request().method() === 'POST'
      ? (submitted++, r.fulfill({ status: 202, json: { id: 'f'.repeat(32) } }))
      : r.fulfill({ json: { jobs: [] } }),
  );
  await page.goto('/device');
  await expect(page.getByRole('heading', { name: 'Движок OpenFlux' })).toBeVisible();
  await expect(page.locator('.service-metric').getByText('Другая версия', { exact: true })).toBeVisible();
  await expect(page.getByText('Больше не поддерживается, а на ней остались ноды (2).', { exact: false })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Показать эти ноды' })).toHaveAttribute(
    'href',
    '/nodes?status=all&engine=v0.17.0',
  );
  await page.getByRole('button', { name: 'Установить OpenFlux v0.18.0', exact: true }).click();
  await expect.poll(() => submitted).toBe(1);
  await settle(page);
  await page.clock.runFor(30000);
  await settle(page);
  expect(calls.nodes).toBe(0);
});

test('accounts follow a running job and stop polling after completion', async ({ page }) => {
  const calls = await fixture(page);
  const job: Partial<JobRecord> = { id: 'f'.repeat(32), kind: 'yandex.refresh', state: 'running', progress: 'working' };
  calls.setJobs([job]);
  await page.clock.install();
  await page.goto('/accounts');
  await expect(page.getByRole('heading', { name: 'Аккаунты' })).toBeVisible();
  await settle(page);
  const before = calls.jobs;
  calls.setJobs([{ ...job, state: 'succeeded', progress: 'complete' }]);
  await page.clock.runFor(5001);
  await settle(page);
  expect(calls.jobs).toBe(before + 1);
  await page.clock.runFor(30000);
  await settle(page);
  expect(calls.jobs).toBe(before + 1);
  expect(calls.nodes).toBe(0);
});

test('hiding the tab and logout stop reads; returning refreshes immediately', async ({ page }) => {
  const calls = await fixture(page);
  await page.clock.install();
  await page.goto('/nodes');
  await expect(page.getByRole('button', { name: 'Обновить', exact: true })).toBeVisible();
  await settle(page);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const before = { nodes: calls.nodes, jobs: calls.jobs };
  await page.clock.runFor(30000);
  await settle(page);
  expect({ nodes: calls.nodes, jobs: calls.jobs }).toEqual(before);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => calls.nodes).toBe(before.nodes + 1);
  await settle(page);
  expect(calls.jobs).toBe(before.jobs + 1);
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Вход в панель' })).toBeVisible();
  const last = { nodes: calls.nodes, jobs: calls.jobs };
  await page.clock.runFor(30000);
  await settle(page);
  expect({ nodes: calls.nodes, jobs: calls.jobs }).toEqual(last);
});

test('navigation cancels a slow read and late data cannot reach another page', async ({ page }) => {
  const calls = await fixture(page);
  await page.clock.install();
  await page.goto('/nodes');
  await expect(page.getByRole('button', { name: 'Обновить', exact: true })).toBeVisible();
  await settle(page);
  let release!: () => void,
    started = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(nodeListUrl, async (r) => {
    started = true;
    await gate;
    await nodeListReply(r, [{ id: 'b'.repeat(32), name: 'Late node', transport: 'boards' }]).catch(() => {});
  });
  await page.clock.runFor(10001);
  await expect.poll(() => started).toBe(true);
  // Desktop links avoid opening an animated temporary drawer under the mock clock.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.clock.runFor(500);
  await page.getByRole('link', { name: 'Аккаунты', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Аккаунты' })).toBeVisible();
  release();
  await settle(page);
  const before = calls.jobs;
  await page.clock.runFor(30000);
  await settle(page);
  expect(calls.jobs).toBe(before);
  await expect(page.getByText('Late node')).toHaveCount(0);
});
