import { parseListQuery, selectNodeEvents } from '../../shared/panel-lists';
import type { JobRecord, JobState } from '../../shared/models';
import { jobReply, jobsUrl } from './panel-list-fixture';
import { mockAccounts } from './accounts-fixture';
import { nodeListUrl, nodeListReply } from './node-list-fixture';
import { test, expect, type Page } from '@playwright/test';
import { mockDevice } from './device-fixture';
const id = 'a'.repeat(32),
  archiveId = 'b'.repeat(32);
async function go(page: Page, name: string) {
  const menu = page.getByRole('button', { name: 'Открыть меню' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('link', { name, exact: true }).click();
  if (await menu.isVisible()) await expect(page.getByRole('link', { name, exact: true })).not.toBeInViewport();
}
test.beforeEach(async ({ page }) => {
  await mockDevice(page);
  await mockAccounts(page);
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) =>
    nodeListReply(r, [{ id, name: 'Дом', transport: 'telemost', lifecycle: 'ready', service: 'active' }]),
  );
  await page.route('**/api/nodes/deleted', (r) =>
    nodeListReply(r, [
      {
        id: archiveId,
        name: 'Архивная нода',
        transport: 'boards',
        lifecycle: 'deleted',
        service: 'inactive',
      },
    ]),
  );
  await page.route(jobsUrl, (r) =>
    jobReply(r, [{ id: 'c'.repeat(32), node_id: id, kind: 'node.start', state: 'running', progress: 'working' }]),
  );
  await page.route('**/api/yandex', (r) =>
    r.fulfill({ json: { signed_in: true, user: { login: 'test' }, busy: false, nodes: [id] } }),
  );
  await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
  await page.route('**/api/version', (r) => r.fulfill({ json: { version: '0.2.0-dev', revision: null } }));
  await page.route('**/api/panel/updates', (r) =>
    r.fulfill({
      json: { enabled: true, current: '0.2.0-dev', checked_at: null, latest: null, available: false, failed: false },
    }),
  );
  await page.route('**/api/nodes/' + id + '/events?**', (r) =>
    r.fulfill({ json: { events: [], total: 0, query: { page: 1 } } }),
  );
});
for (const width of [360, 1280])
  test(`navigation, direct URLs, history and scoped sections ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Обзор', level: 1 })).toBeVisible();
    await expect(page.locator('.v-list-item--active')).toHaveText('Обзор');
    await go(page, 'Ноды');
    await expect(page).toHaveURL(/\/nodes$/);
    await expect(page.getByText('Дом', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Аккаунты' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Настройки', exact: true })).toHaveCount(0);
    await go(page, 'Аккаунты');
    await expect(page.getByRole('heading', { name: 'Аккаунты' })).toBeVisible();
    await expect(page.locator('[data-node-id]')).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(/\/nodes$/);
    await page.goForward();
    await expect(page).toHaveURL(/\/accounts$/);
    await page.reload();
    await expect(page.getByRole('cell', { name: 'test', exact: true })).toBeVisible();
    await go(page, 'Устройство');
    await expect(page.getByRole('heading', { name: 'Движок OpenFlux', exact: true })).toBeVisible();
    await go(page, 'Настройки');
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole('heading', { name: 'Пароль панели' })).toBeVisible();
    await page.waitForTimeout(350);
    await page.screenshot({ path: `test-results/settings-${width}.png`, fullPage: true });
    await page.reload();
    await expect(page.getByLabel('Текущий пароль')).toBeVisible();
    await go(page, 'Задания');
    await expect(page.getByText('Запуск ноды', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Дом', exact: true }).click();
    await page.getByRole('button', { name: 'Журнал', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Журнал ноды' })).toBeVisible();
    await page.getByRole('button', { name: 'Журнал', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Первый запуск', exact: true })).toHaveCount(0);
    await page.goto('/setup');
    await expect(page).toHaveURL('/');
    await expect(page.getByRole('heading', { name: 'Обзор', level: 1 })).toBeVisible();
    await go(page, 'Ноды');
    await expect(page.getByRole('heading', { name: 'Ноды', level: 1 })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.locator('.v-list-item--active')).toHaveCount(1);
    await expect(page.locator('.v-list-item--active')).toHaveText('Ноды');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `test-results/routes-${width}.png`, fullPage: true });
    await page.goto('/missing-page');
    await expect(page.getByRole('heading', { name: 'Страница не найдена' })).toBeVisible();
    await page.getByRole('link', { name: 'На главную' }).click();
    await expect(page).toHaveURL('/');
    expect(errors).toEqual([]);
  });
test('deleted and unknown node direct URLs; active list is restored after archive detail', async ({ page }) => {
  await page.goto('/nodes/' + archiveId);
  await expect(page.getByRole('heading', { name: 'Архивная нода' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Восстановить', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Архивная нода' })).toBeVisible();
  await page.goto('/nodes/missing');
  await expect(page.getByRole('heading', { name: 'Нода не найдена' })).toBeVisible();
  await page.getByRole('link', { name: 'К списку нод' }).click();
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
});
test('login retains only current internal URL, ignoring external return parameters', async ({ page }) => {
  let signed = false;
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: signed, password_set: true, csrf: signed ? 'a'.repeat(64) : undefined } }),
  );
  await page.route('**/api/login', (r) => {
    signed = true;
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto('/device?redirect=https://example.com');
  await page.getByLabel('Пароль панели').fill('test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Движок OpenFlux' })).toBeVisible();
  await expect(page).toHaveURL(/\/device\?redirect=/);
});
test('Yandex attempt survives route change and route-specific polling stops', async ({ page }) => {
  const attemptId = 'd'.repeat(32);
  let phase = 'waiting',
    polls = 0,
    watchdog = 0;
  await page.route('**/api/watchdog', (r) => {
    watchdog++;
    return r.fulfill({ json: { enabled: true, nodes: {} } });
  });
  await page.route('**/api/yandex/settings', (r) => r.fulfill({ json: { ok: true } }));
  await page.route('**/api/yandex/login', (r) => r.fulfill({ json: { attempt_id: attemptId, state: 'starting' } }));
  await page.route('**/api/yandex/login/' + attemptId, (r) => {
    polls++;
    return r.fulfill({
      json: { state: phase, link: 'https://passport.yandex.ru/test', user: { login: 'test', name: 'Test' } },
    });
  });
  await page.goto('/accounts');
  await page.getByRole('link', { name: 'Открыть аккаунт' }).click();
  await page.getByRole('button', { name: 'Войти в Яндекс', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Открыть подтверждение в Яндексе' })).toBeVisible();
  await go(page, 'Устройство');
  await expect(page.getByRole('switch', { name: 'Проверять и перезапускать ноды' })).toBeChecked();
  await go(page, 'Ноды');
  const before = polls,
    wd = watchdog;
  await page.waitForTimeout(6000);
  expect(polls).toBe(before);
  expect(watchdog).toBe(wd);
  phase = 'confirmed';
  await go(page, 'Аккаунты');
  await page.getByRole('link', { name: 'Открыть аккаунт' }).click();
  await expect(page.getByRole('button', { name: 'Да, сохранить вход' })).toBeVisible();
});
test('submitted job remains visible across navigation and updates on Actions', async ({ page }) => {
  let state: JobState = 'queued',
    submitted = false;
  await page.route(jobsUrl, (r) => {
    if (r.request().method() === 'POST') {
      submitted = true;
      return r.fulfill({ status: 202, json: { id: 'f'.repeat(32) } });
    }
    return jobReply(
      r,
      submitted
        ? [
            {
              id: 'f'.repeat(32),
              node_id: id,
              kind: 'node.stop',
              state,
              progress: state === 'succeeded' ? 'complete' : 'queued',
            },
          ]
        : [],
    );
  });
  await page.goto('/nodes');
  await page.locator('.node-power-switch .v-selection-control__wrapper').click();
  await expect.poll(() => submitted).toBe(true);
  await go(page, 'Задания');
  await expect(page.getByText('Остановка ноды', { exact: true })).toBeVisible();
  state = 'succeeded';
  await page.getByRole('button', { name: 'Обновить', exact: true }).click();
  await expect(page.getByText('Готово', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Дом', exact: true }).click();
  await expect(page).toHaveURL(new RegExp('/nodes/' + id + '$'));
});

for (const width of [360, 1280])
  test(`session tasks show progress, targets and errors at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const timestamp = '2026-12-02T12:41:06.000Z';
    const jobs = [
      { kind: 'yandex.refresh', account_id: 'yandex', state: 'failed' as const, progress: 'account_operation_failed' },
      { kind: 'node.restart', node_id: id, state: 'running' as const, progress: 'working' },
      { kind: 'node.delete', node_id: archiveId, state: 'succeeded' as const, progress: 'complete' },
      { kind: 'engine.install', state: 'succeeded' as const, progress: 'complete' },
    ].map((job, i) => ({
      ...job,
      id: String(i),
      created_at: new Date(Date.parse(timestamp) + (i === 1 ? 0 : -1000 * i)).toISOString(),
      updated_at: timestamp,
    }));
    await page.route(jobsUrl, (r) => jobReply(r, jobs));
    await page.goto('/actions');
    const rows = page.locator('tbody tr');
    await expect(rows).toHaveCount(4);
    await expect(rows.first()).toContainText('Перезапуск ноды');
    await expect(rows.first().locator('time')).toHaveAttribute('datetime', timestamp);
    await expect(rows.nth(1)).toContainText('Проверьте аккаунт');
    await expect(rows.nth(1).getByRole('link')).toHaveAttribute('href', '/accounts/yandex');
    await expect(rows.nth(2).getByRole('link')).toHaveText('Архивная нода');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: `test-results/tasks-${width}.png`, fullPage: true });
    await rows.first().getByRole('link').click();
    await page.route('**/api/nodes/' + id + '/events?**', (r) => r.fulfill({ status: 503, json: {} }));
    await page.getByRole('button', { name: 'Журнал', exact: true }).click();
    const journal = page.getByRole('region', { name: 'Журнал ноды' });
    await expect(journal.getByRole('alert')).toBeVisible();
    await expect(journal.getByText('Действий пока нет.')).toHaveCount(0);
  });

test('task pagination, sorting and filtering request server pages and restore URL state', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const jobs: Partial<JobRecord>[] = Array.from({ length: 26 }, (_, i) => ({
    id: String(i),
    kind: i === 25 ? 'node.start' : 'node.stop',
    state: 'succeeded',
    progress: 'complete',
    created_at: new Date(Date.UTC(2026, 11, 2, 12, 30, 30 - i)).toISOString(),
  }));
  let reads = 0;
  await page.route(jobsUrl, (r) => {
    reads++;
    return jobReply(r, jobs);
  });
  await page.goto('/actions');
  const rows = page.locator('tbody tr');
  await expect(rows).toHaveCount(25);
  const initialReads = reads;
  await page.getByRole('button', { name: 'Следующая страница' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Запуск ноды');
  await page.getByRole('columnheader', { name: 'Операция' }).click();
  await expect(rows).toHaveCount(25);
  await expect(rows.first()).toContainText('Запуск ноды');
  expect(reads).toBeGreaterThanOrEqual(initialReads + 2);
  await expect(page).toHaveURL(/sort=operation/);
  const search = page.getByRole('textbox', { name: 'Найти задание' });
  await search.fill('Запуск');
  await expect(rows).toHaveCount(1);
  const url = page.url();
  expect(new URL(url).searchParams.get('q')).toBe('Запуск');
  await page.reload();
  await expect(search).toHaveValue('Запуск');
  await expect(rows).toHaveCount(1);
  await page.goBack();
  await expect(rows).toHaveCount(25);
  await page.goForward();
  await expect(rows).toHaveCount(1);
});

test('inline journal loads on demand and applies pagination and filters on the server', async ({ page }) => {
  const events: JobRecord[] = Array.from({ length: 51 }, (_, index) => ({
    id: String(index),
    kind: index === 0 ? 'node.start' : 'node.stop',
    state: index === 0 ? 'failed' : 'succeeded',
    progress: 'complete',
    created_at: '2026-12-01',
    updated_at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
  }));
  const requests: URLSearchParams[] = [];
  await page.route('**/api/nodes/' + id + '/events?**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    const matches = events.filter((event) => !params.get('state') || params.get('state') === event.state);
    return route.fulfill({ json: selectNodeEvents(matches, parseListQuery('journal', Object.fromEntries(params))) });
  });
  await page.goto('/nodes/' + id + '?returnTo=/nodes');
  const toggle = page.getByRole('button', { name: 'Журнал', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(requests).toHaveLength(0);
  await toggle.click();
  const region = page.getByRole('region', { name: 'Журнал ноды' }),
    rows = region.locator('tbody tr');
  await expect(rows).toHaveCount(25);
  await region.getByRole('button', { name: 'Следующая страница' }).click();
  await expect.poll(() => requests.at(-1)?.get('page')).toBe('2');
  await region.getByRole('button', { name: 'Следующая страница' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Запуск ноды');
  await region
    .locator('.v-select')
    .filter({ has: page.getByRole('combobox', { name: 'Статус' }) })
    .click();
  await page.getByRole('option', { name: 'Ошибка', exact: true }).click();
  await expect.poll(() => requests.at(-1)?.get('state')).toBe('failed');
  expect(requests.at(-1)?.get('page')).toBe('1');
  await region.getByRole('textbox', { name: 'Найти запись', exact: true }).fill('Остановка');
  await expect(region.getByText('По этим фильтрам записей нет.')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await toggle.click();
  await expect(region).toHaveCount(0);
});

test('a tab from before an update reloads when a page of the old build is gone', async ({ page }) => {
  // Like the server after an update: the old page chunk is gone until the tab loads the new build.
  let reloaded = false;
  page.on('request', (request) => {
    if (request.resourceType() === 'document' && new URL(request.url()).pathname === '/accounts') reloaded = true;
  });
  await page.route('**/assets/AccountsPage-*.js', (r) => (reloaded ? r.fallback() : r.fulfill({ status: 404 })));
  await page.goto('/nodes');
  await expect(page.getByText('Дом', { exact: true })).toBeVisible();
  await go(page, 'Аккаунты');
  await expect(page).toHaveURL(/\/accounts$/);
  await expect(page.getByRole('heading', { name: 'Аккаунты' })).toBeVisible();
  expect(reloaded).toBe(true);
});
