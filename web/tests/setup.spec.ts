import { nodeListUrl, nodeListReply } from './node-list-fixture';
import { test, expect } from '@playwright/test';
import { mockDevice, readyEngine, readyL3, readyMetrics } from './device-fixture';
import { jobBody, type SubmittedJob } from './requests';
test.beforeEach(async ({ page }) => {
  await page.route('**/api/metrics', (r) => r.fulfill({ json: readyMetrics }));
});
test('first launch uses device and nodes pages to prepare L3 and create a first node', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let installed = false,
    l3 = false;
  const requests: SubmittedJob[] = [],
    jobs: { id: string; kind: string; state: string; progress: string }[] = [];
  await page.route('**/api/nodes/deleted', (r) => nodeListReply(r, []));
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) => nodeListReply(r, []));
  await page.route('**/api/accounts', (r) => r.fulfill({ json: { accounts: [] } }));
  await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
  await page.route('**/api/engines', (r) =>
    r.fulfill({
      json: {
        ...readyEngine,
        installed: installed ? readyEngine.installed : [],
      },
    }),
  );
  await page.route('**/api/setup', (r) =>
    r.fulfill({ json: { ...readyL3, ready: l3, rule: l3, persistent: l3, monitoring: l3 } }),
  );
  await page.route('**/api/jobs', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { jobs } });
    const input = jobBody(r.request());
    requests.push(input);
    if (input.kind === 'engine.install') installed = true;
    if (input.kind === 'system.prepare-l3') l3 = true;
    const job = {
      id: String(requests.length).padStart(32, '0'),
      kind: input.kind,
      state: 'succeeded',
      progress: 'complete',
    };
    jobs.push(job);
    return r.fulfill({ status: 202, json: job });
  });
  await page.goto('/nodes');
  // Without nodes there is nothing to filter: the node list says what to do first.
  const empty = page.getByRole('region', { name: 'Нод пока нет' });
  await expect(empty).toContainText('сначала установите движок OpenFlux');
  await expect(page.getByRole('button', { name: 'Добавить ноду', exact: true })).toBeDisabled();
  await expect(page.getByRole('region', { name: 'Фильтры нод' })).toHaveCount(0);
  await empty.getByRole('link', { name: '«Устройство»' }).click();
  await expect(page).toHaveURL(/\/device$/);
  await expect(page.getByRole('heading', { name: 'Устройство', exact: true })).toBeFocused();
  await expect(page.getByRole('link', { name: 'OpenFluxTeam/OpenFlux', exact: true })).toHaveAttribute(
    'href',
    'https://github.com/OpenFluxTeam/OpenFlux',
  );
  // The panel offers only the engine it supports; nothing else to choose from.
  await expect(page.getByRole('button', { name: /^Установить OpenFlux/ })).toHaveCount(1);
  await page.getByRole('button', { name: 'Установить OpenFlux v0.18.0', exact: true }).click();
  await expect(page.getByText('Установлена.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Подготовить L3', exact: true }).click();
  await expect(page.getByText('L3 готов', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('L3 готов', { exact: true })).toBeVisible();
  await page.goto('/nodes');
  await expect(empty).toContainText('Нажмите «Добавить ноду»');
  await page.getByRole('button', { name: 'Добавить ноду', exact: true }).click();
  await page.getByLabel('Имя ноды', { exact: true }).fill('Первая');
  await page.getByLabel('Ссылка на встречу, доску или документ').fill('https://telemost.yandex.ru/j/12345678901234');
  // With one installed version there is nothing to choose.
  await expect(page.getByLabel('Версия OpenFlux')).toHaveCount(0);
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => requests.length).toBe(3);
  expect(requests[2]!.mode).toBe('l3');
  expect(requests[2]).not.toHaveProperty('version');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});
test('a node cannot be added without an installed engine; nodes only in the trash are mentioned', async ({ page }) => {
  const node = { id: 'a'.repeat(32), name: 'Дом', transport: 'telemost', engine_version: 'v0.17.0' };
  let lifecycle: 'ready' | 'deleted' = 'ready';
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) => nodeListReply(r, [{ ...node, lifecycle }]));
  await page.route('**/api/metrics', (r) =>
    r.fulfill({ json: { ...readyMetrics, nodes: [{ ...node, lifecycle: 'ready', blocked: false }] } }),
  );
  await page.route('**/api/accounts', (r) => r.fulfill({ json: { accounts: [] } }));
  await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
  await page.route('**/api/engines', (r) => r.fulfill({ json: { ...readyEngine, installed: [] } }));
  await page.route('**/api/setup', (r) => r.fulfill({ json: readyL3 }));
  await page.route('**/api/jobs', (r) => r.fulfill({ json: { jobs: [] } }));
  await page.goto('/nodes');
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
  await expect(page.getByText('Нод пока нет')).toHaveCount(0);
  // Without an engine a node cannot be created; the disabled button says what to do first.
  await expect(page.getByRole('button', { name: 'Добавить ноду', exact: true })).toBeDisabled();
  await page.getByRole('group', { name: 'Добавить ноду', exact: true }).focus();
  await expect(page.getByRole('tooltip').getByText(/Сначала установите движок OpenFlux/)).toBeVisible();
  await page.goto('/device');
  await expect(page.getByText('Больше не поддерживается, а на ней остались ноды (1).', { exact: false })).toBeVisible();
  lifecycle = 'deleted';
  await page.goto('/nodes');
  await expect(page.getByRole('status').filter({ hasText: 'Нод пока нет. Удалённые можно показать' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Нод пока нет' })).toHaveCount(0);
});
test('node journal persists across sessions; a node moves to another engine from its page', async ({ page }) => {
  const a = 'a'.repeat(32),
    b = 'b'.repeat(32),
    requests: SubmittedJob[] = [];
  await page.route('**/api/metrics', (r) =>
    r.fulfill({
      json: {
        ...readyMetrics,
        nodes: [a, b].map((id, i) => ({
          id,
          name: 'Нода ' + i,
          engine_version: 'v0.17.0',
          lifecycle: 'ready',
          blocked: false,
        })),
      },
    }),
  );
  await page.route('**/api/nodes/deleted', (r) => nodeListReply(r, []));
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) =>
    nodeListReply(
      r,
      [a, b].map((id, i) => ({
        id,
        name: 'Нода ' + i,
        transport: 'telemost',
        lifecycle: 'ready',
        service: 'inactive',
        mode: 'l3',
        engine_version: 'v0.17.0',
        previous_engine: 'v0.16.0',
      })),
    ),
  );
  await page.route('**/api/accounts', (r) => r.fulfill({ json: { accounts: [] } }));
  await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
  await page.route('**/api/engines', (r) =>
    r.fulfill({
      json: {
        // When the panel next supports two versions, a node moves between them on its page.
        supported: ['v0.17.1', 'v0.18.0'],
        sources: { 'v0.17.1': 'p1neappleXpress/OpenFlux', 'v0.18.0': 'OpenFluxTeam/OpenFlux' },
        can_build: true,
        architecture: 'amd64',
        installed: ['v0.17.1', 'v0.18.0'].map((version) => ({ version, architecture: 'amd64' })),
      },
    }),
  );
  await page.route('**/api/setup', (r) => r.fulfill({ json: readyL3 }));
  await page.route('**/api/jobs', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({ json: { jobs: [] } })
      : (requests.push(jobBody(r.request())), r.fulfill({ status: 202, json: { id: 'c'.repeat(32) } })),
  );
  await page.route('**/api/nodes/' + a + '/events?**', (r) =>
    r.fulfill({
      json: {
        total: 1,
        query: { page: 1 },
        events: [
          {
            id: 'e'.repeat(32),
            kind: 'node.create',
            state: 'succeeded',
            progress: 'complete',
            updated_at: '2026-11-18T10:00:00Z',
          },
        ],
      },
    }),
  );
  await page.goto('/nodes?status=all');
  await page.getByRole('textbox', { name: 'Найти ноду', exact: true }).fill('Нода 0');
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
  await page.getByRole('link', { name: 'Просмотреть ноду', exact: true }).click();
  await page.getByRole('button', { name: 'Журнал', exact: true }).click();
  await expect(
    page.getByRole('row').filter({ hasText: 'Создание ноды' }).getByRole('cell', { name: 'Готово' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Журнал', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Перевести на OpenFlux v0.18.0', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Перевести на OpenFlux v0.17.1', exact: true }).click();
  await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual({ kind: 'node.engine', node_id: a, version: 'v0.17.1' });
  await page.goto('/device');
  // The engine block says whether a version is installed; it does not list the nodes on it.
  await expect(page.getByText('Установлена.', { exact: true })).toHaveCount(2);
  await expect(page.getByText(/Нода 0/)).toHaveCount(0);
  // With two installed versions a new node offers the choice, newest first.
  await page.goto('/nodes');
  await page.getByRole('button', { name: 'Добавить ноду', exact: true }).click();
  await expect(page.getByLabel('Версия OpenFlux')).toBeVisible();
  await page.getByLabel('Имя ноды', { exact: true }).fill('Новая');
  await page.getByLabel('Ссылка на встречу, доску или документ').fill('https://telemost.yandex.ru/j/12345678901234');
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).toMatchObject({ kind: 'node.create', version: 'v0.18.0' });
});

test('experimental update warns about permanent deletion including trash and requires confirmation', async ({
  page,
}) => {
  const writes: unknown[] = [];
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) => nodeListReply(r, []));
  await page.route('**/api/accounts', (r) => r.fulfill({ json: { accounts: [] } }));
  await page.route('**/api/setup', (r) => r.fulfill({ json: readyL3 }));
  await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
  const previous = 'dev-aaaaaaaaaaaa',
    confirm = 'b'.repeat(64);
  await page.route('**/api/engines', (r) =>
    r.fulfill({
      json: {
        ...readyEngine,
        supported: [previous, ...readyEngine.supported],
        installed: [...readyEngine.installed, { architecture: 'amd64', version: previous }],
        experimental: {
          version: 'dev-bbbbbbbbbbbb',
          commit: 'b'.repeat(40),
          previous,
          date: '2026-12-12',
          message: 'update',
          passed: false,
          confirm,
          nodes: [
            { name: 'Проверка', id: '1', lifecycle: 'ready' },
            { name: 'Архив', id: '2', lifecycle: 'deleted' },
          ],
        },
      },
    }),
  );
  await page.route('**/api/jobs', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { jobs: [] } });
    writes.push(jobBody(r.request()));
    return r.fulfill({ status: 202, json: { id: 'a'.repeat(32) } });
  });
  await page.goto('/device');
  // Whose tests failed, and that the stable version is not affected.
  const failedTests = 'Эта экспериментальная версия не прошла тесты разработчиков OpenFlux.';
  await expect(page.getByText(failedTests + ' Стабильной версии это не касается.')).toBeVisible();
  const update = page.getByRole('button', { name: 'Обновить ядро', exact: true });
  await update.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(failedTests);
  await expect(dialog).toContainText('Стабильной версии это не касается.');
  await expect(dialog).toContainText('Архив (в корзине)');
  await expect(dialog).toContainText('Проверка');
  await dialog.getByText('Отмена').click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([]);
  await update.click();
  await dialog.getByText('Обновить и удалить ноды').click();
  await expect.poll(() => writes).toEqual([{ kind: 'engine.experimental', confirm }]);
});

test('without the build service the experimental version cannot be built and the page says why', async ({ page }) => {
  await mockDevice(page);
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) => nodeListReply(r, []));
  await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
  let can_build = false;
  await page.route('**/api/engines', (r) =>
    r.fulfill({
      json: {
        ...readyEngine,
        can_build,
        experimental: {
          version: 'dev-bbbbbbbbbbbb',
          commit: 'b'.repeat(40),
          previous: null,
          date: '2026-12-12',
          message: 'update',
          passed: true,
          confirm: 'b'.repeat(64),
          nodes: [],
        },
      },
    }),
  );
  // A build that was started before the panel could tell that there is no service.
  const failed = {
    id: 'c'.repeat(32),
    kind: 'engine.experimental',
    resource: 'engine',
    state: 'failed',
    progress: 'build_failed',
    created_at: '2026-12-28T20:07:26.655Z',
    updated_at: '2026-12-28T20:07:26.915Z',
  };
  await page.route('**/api/jobs', (r) => r.fulfill({ json: { jobs: [failed] } }));
  await page.goto('/device');
  const build = page.getByRole('button', { name: 'Собрать и установить' });
  await expect(build).toBeDisabled();
  await expect(build).toHaveAccessibleDescription(/нет службы сборки/);
  await expect(page.getByText('Локальная сборка не удалась')).toBeHidden();

  can_build = true;
  await page.reload();
  await expect(build).toBeEnabled();
  await expect(page.getByText('нет службы сборки')).toBeHidden();
  await expect(page.getByText('Локальная сборка не удалась')).toBeVisible();
});
