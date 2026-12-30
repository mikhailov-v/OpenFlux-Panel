// The overview: what needs the owner and how the nodes are.
import { expect, test, type Page } from '@playwright/test';
import type { EngineStatus, ManagedNode, PanelUpdateStatus } from '../../shared/models';
import { attentionItems, type PanelState } from '../src/utils/attention';
import { currentPanel, mockDevice, readyEngine, readyL3, readyMetrics } from './device-fixture';
import { nodeListReply, nodeListUrl } from './node-list-fixture';
import { jobReply, jobsUrl } from './panel-list-fixture';

const node = (n: number, extra: Partial<ManagedNode> = {}) =>
  ({
    id: String(n).repeat(32),
    name: 'Нода ' + n,
    transport: 'telemost',
    mode: 'l3',
    lifecycle: 'ready',
    service: 'active',
    blocked: false,
    ...extra,
  }) as ManagedNode;
const check = (status: NonNullable<ManagedNode['check']>['status']) => ({
  status,
  checked_at: null,
  next_at: null,
  failures: 0,
  restarts: 0,
});
const newer: PanelUpdateStatus = {
  ...currentPanel,
  latest: { version: '0.4.0', date: null, notes: '' },
  available: true,
};
const healthy: PanelState = {
  nodes: [node(1)],
  engine: readyEngine as unknown as EngineStatus,
  l3: readyL3,
  watchdog: true,
  update: currentPanel,
};
const keys = (state: Partial<PanelState>) => attentionItems({ ...healthy, ...state }).map((item) => item.key);

test('a healthy panel, and one that is not read yet, need no attention', () => {
  expect(keys({})).toEqual([]);
  expect(keys({ nodes: [], engine: null, l3: null, watchdog: null, update: null })).toEqual([]);
  // A stopped node is the owner's choice, and a captcha says nothing about the tunnel.
  expect(keys({ nodes: [node(1, { service: 'inactive' }), node(2, { check: check('probe_blocked') })] })).toEqual([]);
});

test('each broken node is listed once, with its most serious problem', () => {
  const items = attentionItems({
    ...healthy,
    nodes: [
      node(1, { blocked: true, service: 'failed' }),
      node(2, { service: 'failed', check: check('probe_failed') }),
      node(3, { lifecycle: 'error', service: 'inactive' }),
      node(4, { check: check('probe_failed') }),
      node(5),
    ],
  });
  expect(items.map((item) => item.text)).toEqual([
    'Нода «Нода 1»: нужно восстановить управление.',
    'Нода «Нода 2»: ошибка.',
    'Нода «Нода 3»: ошибка.',
    'Нода «Нода 4»: туннель не отвечает.',
  ]);
  expect(items[0]!.to).toBe('/nodes/' + '1'.repeat(32));
});

test('many broken nodes are summed up', () => {
  const items = attentionItems({
    ...healthy,
    nodes: [1, 2, 3, 4, 5, 6, 7].map((n) => node(n, { service: 'failed' })),
  });
  expect(items).toHaveLength(6);
  expect(items[5]).toMatchObject({ text: 'Ещё нод с проблемами: 2.', to: '/nodes' });
});

test('device problems are reported when they matter to the nodes', () => {
  const noEngine = { ...healthy.engine!, installed: [] },
    noL3 = { ...healthy.l3!, ready: false };
  expect(keys({ engine: noEngine, l3: noL3, watchdog: false, update: newer })).toEqual([
    'engine',
    'l3',
    'watchdog',
    'update',
  ]);
  expect(keys({ nodes: [node(1, { mode: 'l4' })], l3: noL3 })).toEqual([]);
  expect(keys({ nodes: [node(1, { check: check('network_unavailable') })] })).toEqual(['network']);
  // Before the first node only the engine is a must.
  expect(keys({ nodes: [], engine: noEngine, l3: noL3, watchdog: false })).toEqual(['engine']);
  const damaged = { ...healthy.engine!, damaged: [{ version: 'v0.18.0', architecture: 'amd64' }] };
  expect(keys({ engine: damaged })).toEqual(['damaged-v0.18.0']);
});

async function fixture(page: Page, nodes: ManagedNode[]) {
  await mockDevice(page);
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
  await page.route(nodeListUrl, (r) => nodeListReply(r, nodes));
  await page.route(jobsUrl, (r) => jobReply(r, []));
}

for (const width of [360, 1280])
  test(`the overview leads to broken nodes, filtered lists and services ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const broken = node(1, { name: 'Дом', service: 'failed' });
    await fixture(page, [broken, node(2), node(3), node(4, { service: 'inactive' })]);
    await page.route('**/api/panel/updates', (r) => r.fulfill({ json: newer }));
    await page.route('**/api/metrics', (r) =>
      r.fulfill({
        json: {
          ...readyMetrics,
          services: [{ node_id: node(2).id, memory_bytes: 1048576, cpu_percent: 1 }],
          nodes: [node(2)],
        },
      }),
    );
    await page.goto('/');
    await expect(page).toHaveTitle('Обзор — OpenFlux Panel');
    const attention = page.getByRole('region', { name: 'Требует внимания' });
    await expect(attention.getByRole('listitem')).toHaveText([/Нода «Дом»: ошибка/, /Доступна версия панели 0\.4\.0/]);
    await expect(attention.getByRole('link', { name: 'Открыть ноду' })).toHaveAttribute('href', '/nodes/' + broken.id);

    const summary = page.getByRole('region', { name: 'Ноды' });
    await expect(summary.getByRole('link')).toHaveText([
      /Всего\s*4/,
      /Работают\s*2/,
      /Остановлены\s*1/,
      /С ошибкой\s*1/,
    ]);
    await expect(page.locator('.service-metric').getByRole('link', { name: 'Нода 2' })).toHaveAttribute(
      'href',
      '/nodes/' + node(2).id,
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await summary.getByRole('link', { name: /Работают/ }).click();
    await expect(page).toHaveURL(/\/nodes\?status=running$/);
    await expect(page.locator('[data-node-id]')).toHaveCount(2);
    // The filtered page of the list does not become the counts of the overview.
    await page.goBack();
    await expect(summary.getByRole('link').first()).toHaveText(/Всего\s*4/);
    expect(errors).toEqual([]);
  });

test('a new panel says that the engine comes first', async ({ page }) => {
  await fixture(page, []);
  await page.route('**/api/engines', (r) => r.fulfill({ json: { ...readyEngine, installed: [] } }));
  await page.goto('/');
  const attention = page.getByRole('region', { name: 'Требует внимания' });
  await expect(attention.getByRole('listitem')).toHaveText([/Движок OpenFlux не установлен/]);
  await expect(attention.getByRole('link')).toHaveAttribute('href', '/device');
  await expect(page.getByRole('region', { name: 'Ноды' }).getByRole('link').first()).toHaveText(/Всего\s*0/);
});
