import { test, expect, type Page } from '@playwright/test';
import { mockDevice } from './device-fixture';
import { nodeListUrl, nodeListReply } from './node-list-fixture';
import type { ManagedNode } from '../../shared/models';
import { jobBody } from './requests';
const sample = (i: number, extra: Partial<ManagedNode> = {}): ManagedNode => ({
  id: i.toString(16).padStart(32, '0'),
  name: 'Нода ' + i,
  transport: 'boards',
  lifecycle: 'ready',
  service: 'active',
  mode: 'l4',
  enabled: true,
  engine_version: 'v0.17.1',
  blocked: false,
  last_error: null,
  desired_state: 'running',
  created_at: '2026-11-28',
  updated_at: '2026-11-28',
  ...extra,
});
async function fixture(page: Page, values: ManagedNode[]) {
  await mockDevice(page);
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route('**/api/yandex', (r) => r.fulfill({ json: { signed_in: false, nodes: [] } }));
  await page.route('**/api/jobs', (r) => r.fulfill({ json: { jobs: [] } }));
  await page.route(nodeListUrl, (r) => nodeListReply(r, values));
  await page.route('**/api/nodes/deleted', (r) =>
    r.fulfill({ json: { nodes: values.filter((n) => n.lifecycle === 'deleted') } }),
  );
}
async function choose(page: Page, label: string, option: string) {
  await page
    .locator('.v-select')
    .filter({ has: page.getByRole('combobox', { name: label, exact: true }) })
    .click();
  await page.getByRole('option', { name: option, exact: true }).click();
}
test('default list shows every state, deletion filter, shareable URL, reload, details and Back preserve filters', async ({
  page,
}) => {
  const values = [
    sample(1),
    sample(2, { service: 'inactive' }),
    sample(3, { lifecycle: 'deleted', service: 'inactive' }),
    sample(4, { service: 'failed' }),
  ];
  await fixture(page, values);
  await page.goto('/nodes');
  // Stopped and failed nodes stay visible by default; only deleted ones are hidden.
  await expect(page.locator('[data-node-id]')).toHaveCount(3);
  await expect(page.getByText('Нода 2', { exact: true })).toBeVisible();
  await expect(page.getByText('Нода 3', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: 'Какие ноды показать' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Ещё фильтры', exact: true }).click();
  await choose(page, 'Удалённые ноды', 'Только удалённые (1)');
  await expect(page).toHaveURL(/deletion=deleted/);
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Восстановить', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Удалить навсегда', exact: true })).toHaveCount(0);
  const archived = page.url();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Ещё фильтры (1)' })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('combobox', { name: 'Удалённые ноды', exact: true })).toHaveValue('Только удалённые (1)');
  await page.getByRole('link', { name: 'Просмотреть ноду', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Нода 3', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'К списку нод' }).click();
  await expect(page).toHaveURL(archived);
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
  await page.goto('/nodes?deletion=present&status=all&transport=boards&mode=l4&engine=v0.17.1&enabled=yes&q=Нода%202');
  await expect(page.getByText('Нода 2', { exact: true })).toBeVisible();
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
  // Folded filters open by themselves when a link sets them.
  await expect(page.getByRole('button', { name: 'Ещё фильтры (3)' })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('combobox', { name: 'Режим', exact: true })).toHaveValue('L4');
  await choose(page, 'Состояние', 'Работают');
  await expect(page.locator('[data-node-id]')).toHaveCount(0);
  await page.goBack();
  await expect(page.getByText('Нода 2', { exact: true })).toBeVisible();
});
test('server pagination and sorting are persisted in GET parameters; search resets page', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await fixture(
    page,
    Array.from({ length: 36 }, (_, i) => sample(i + 1)),
  );
  await page.goto('/nodes?page=2&size=10&sort=name&order=desc');
  await expect(page.locator('[data-node-id]')).toHaveCount(10);
  await expect(page.locator('[data-node-id]').first()).toHaveAttribute('data-node-id', sample(26).id);
  await page.getByRole('columnheader', { name: 'Нода', exact: false }).first().click();
  await expect(page).toHaveURL(/order=asc/);
  await page.reload();
  await expect(page.locator('[data-node-id]')).toHaveCount(10);
  await page.getByRole('textbox', { name: 'Найти ноду', exact: true }).fill('Нода 36');
  await expect(page).toHaveURL(/q=/);
  await expect(page).toHaveURL(/page=1/);
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
});
test('permanent deletion requires explicit confirmation and uses the job API', async ({ page }) => {
  const node = sample(7, { lifecycle: 'deleted', service: 'inactive' }),
    values = [node];
  await fixture(page, values);
  const writes: unknown[] = [];
  await page.route('**/api/jobs', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { jobs: [] } });
    writes.push(jobBody(r.request()));
    values.length = 0;
    return r.fulfill({ status: 202, json: { id: 'a'.repeat(32) } });
  });
  await page.goto('/nodes?deletion=deleted');
  await page.getByRole('link', { name: 'Просмотреть ноду', exact: true }).click();
  await page.getByRole('button', { name: 'Удалить навсегда', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('без возможности восстановления');
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Удалить навсегда', exact: true }).click();
  await page.getByRole('button', { name: 'Подтвердить окончательное удаление', exact: true }).click();
  await expect.poll(() => writes).toEqual([{ kind: 'node.purge', node_id: node.id, confirm: node.id }]);
  await expect(page.locator('[data-node-id]')).toHaveCount(0);
});

test('compact table shows labelled SVG icons, hover and keyboard hints, and keeps actions in one row', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await fixture(page, [sample(1), sample(2, { enabled: false, service: 'inactive' })]);
  await page.goto('/nodes?status=all');
  await expect(page.getByRole('heading', { name: /Список нод/ })).toHaveCount(0);
  const row = page.locator('[data-node-id="' + sample(1).id + '"]'),
    cells = row.getByRole('cell');
  await expect(cells.first().getByRole('link')).toHaveCount(0);
  await expect(cells.first()).toHaveText(sample(1).name);
  const view = row.getByRole('link', { name: 'Просмотреть ноду', exact: true });
  await expect(row.getByRole('link')).toHaveCount(1);
  await view.hover();
  await expect(
    page.getByRole('tooltip', { name: 'Просмотреть ноду', exact: true }).locator('.v-overlay__content'),
  ).toBeVisible();
  await expect(cells.nth(2)).toHaveText('');
  await expect(cells.nth(3)).toHaveText('—');
  await expect(cells.nth(6)).toHaveText('');
  await expect(cells.nth(7)).toContainText('Работа ноды «Нода 1»');
  await expect(row.getByRole('button', { name: 'Удалить', exact: true })).toHaveCount(0);
  const state = row.getByRole('img', { name: 'Работает', exact: true });
  await expect(state.locator('svg path')).toHaveCount(1);
  await state.hover();
  await expect(
    page.getByRole('tooltip', { name: 'Работает', exact: true }).locator('.v-overlay__content'),
  ).toBeVisible();
  await row.getByRole('img', { name: 'Автозапуск включён', exact: true }).focus();
  await expect(
    page.getByRole('tooltip', { name: 'Автозапуск включён', exact: true }).locator('.v-overlay__content'),
  ).toBeVisible();
  const power = row.getByRole('switch', { name: 'Работа ноды «Нода 1»' });
  await expect(power).toBeChecked();
  await expect(row.getByRole('link', { name: 'Просмотреть ноду', exact: true })).toHaveAttribute('href', /\/nodes\//);
  const bounds = await row.evaluate((el) => {
    const controls = [...el.querySelectorAll('.node-power-switch,.node-icon-action')].map((e) => ({
      label: e.getAttribute('aria-label') ?? e.querySelector('[aria-label]')?.getAttribute('aria-label'),
      rect: e.getBoundingClientRect(),
    }));
    const track = el.querySelector('.v-switch__track')?.getBoundingClientRect();
    return {
      height: el.getBoundingClientRect().height,
      controls: controls.map(({ label, rect }) => ({
        label,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        height: rect.height,
      })),
      trackWidth: track?.width,
    };
  });
  expect(bounds.height).toBeLessThanOrEqual(48);
  expect(bounds.controls.map((control) => control.label)).toEqual([
    'Работа ноды «Нода 1»',
    'QR-профиль',
    'Просмотреть ноду',
  ]);
  expect(bounds.controls.map((control) => control.top)).toEqual([
    bounds.controls[0]!.top,
    bounds.controls[0]!.top,
    bounds.controls[0]!.top,
  ]);
  expect(bounds.controls[1]!.left - bounds.controls[0]!.right).toBeCloseTo(
    bounds.controls[2]!.left - bounds.controls[1]!.right,
    1,
  );
  expect(bounds.trackWidth).toBeLessThanOrEqual(30);
  await page.setViewportSize({ width: 360, height: 800 });
  const mobile = await row.evaluate((el) =>
    [...el.querySelectorAll('.node-power-switch,.node-icon-action')].map((control) => {
      const rect = control.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top };
    }),
  );
  expect(mobile.map((control) => control.top)).toEqual([mobile[0]!.top, mobile[0]!.top, mobile[0]!.top]);
  expect(mobile[0]!.right).toBeLessThan(mobile[1]!.left);
  expect(mobile[1]!.right).toBeLessThan(mobile[2]!.left);
  const off = page.locator('[data-node-id="' + sample(2).id + '"]');
  await off.getByRole('img', { name: 'Автозапуск выключен', exact: true }).hover();
  await expect(
    page.getByRole('tooltip', { name: 'Автозапуск выключен', exact: true }).locator('.v-overlay__content'),
  ).toBeVisible();
  await expect(off.getByRole('switch', { name: 'Работа ноды «Нода 2»' })).not.toBeChecked();
});
test('unavailable, blocked, failed and preparing nodes retain distinct accessible hints and disabled actions', async ({
  page,
}) => {
  const values = [
    sample(1, { service: 'unknown' }),
    sample(2, { service: 'failed' }),
    sample(3, { blocked: true }),
    sample(4, { lifecycle: 'preparing', service: 'inactive' }),
  ];
  await fixture(page, values);
  await page.goto('/nodes?status=all');
  for (const [i, label] of ['Нет данных', 'Ошибка', 'Нужно восстановить управление', 'Подготовка'].entries())
    await expect(
      page.locator('[data-node-id="' + values[i]!.id + '"]').getByRole('img', { name: label, exact: true }),
    ).toBeVisible();
  const unknown = page.locator('[data-node-id="' + values[0]!.id + '"]');
  await unknown.getByRole('img', { name: 'Автозапуск: нет данных', exact: true }).hover();
  await expect(
    page.getByRole('tooltip', { name: 'Автозапуск: нет данных', exact: true }).locator('.v-overlay__content'),
  ).toBeVisible();
  const blocked = page.locator('[data-node-id="' + values[2]!.id + '"]');
  await expect(blocked.getByRole('switch', { name: 'Работа ноды «Нода 3»' })).toBeDisabled();
});
test('power switches in the list and details send start and stop jobs', async ({ page }) => {
  const node = sample(1);
  await fixture(page, [node]);
  let starting = false;
  const writes: unknown[] = [];
  let runningReads = 0;
  await page.route('**/api/jobs', (route) => {
    if (route.request().method() === 'GET' && starting) runningReads++;
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: {
          jobs: starting ? [{ id: 'a'.repeat(32), node_id: node.id, kind: 'node.start', state: 'running' }] : [],
        },
      });
    const job = jobBody(route.request());
    writes.push(job);
    starting = job.kind === 'node.start';
    node.service = 'inactive';
    return route.fulfill({ status: 202, json: { id: 'a'.repeat(32) } });
  });
  await page.goto('/nodes?status=all');
  const power = page.getByRole('switch', { name: 'Работа ноды «Нода 1»' });
  await expect(power).toBeChecked();
  await page.locator('.node-power-switch .v-selection-control__wrapper').click({ timeout: 5000 });
  await expect.poll(() => writes).toEqual([{ kind: 'node.stop', node_id: node.id }]);
  await expect(power).not.toBeChecked();
  await page.getByRole('link', { name: 'Просмотреть ноду' }).click();
  const detail = page.getByRole('switch', { name: 'Включена' });
  await expect(detail).not.toBeChecked();
  await page.getByText('Включена', { exact: true }).click();
  await expect
    .poll(() => writes)
    .toEqual([
      { kind: 'node.stop', node_id: node.id },
      { kind: 'node.start', node_id: node.id },
    ]);
  await expect.poll(() => runningReads).toBeGreaterThan(0);
  const settings = page.getByRole('button', { name: 'Настройки', exact: true });
  await expect(settings).toBeDisabled();
  await expect(detail).toBeDisabled();
  starting = false;
  node.service = 'active';
  await expect(settings).toBeEnabled({ timeout: 12000 });
  await expect(detail).toBeEnabled();
  await expect(detail).toBeChecked();
});
test.describe('touch hints', () => {
  test.use({ hasTouch: true });
  test('status and autostart hints open on tap without submitting actions', async ({ page }) => {
    await fixture(page, [sample(1)]);
    let writes = 0;
    page.on('request', (r) => {
      if (r.method() !== 'GET') writes++;
    });
    await page.goto('/nodes');
    await page.getByRole('img', { name: 'Работает', exact: true }).tap();
    await expect(
      page.getByRole('tooltip', { name: 'Работает', exact: true }).locator('.v-overlay__content'),
    ).toBeVisible();
    await page.getByRole('img', { name: 'Автозапуск включён', exact: true }).tap();
    await expect(
      page.getByRole('tooltip', { name: 'Автозапуск включён', exact: true }).locator('.v-overlay__content'),
    ).toBeVisible();
    expect(writes).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});

test('tunnel check result is shown in the list and on the node page', async ({ page }) => {
  const checkedAt = new Date(Date.now() - 12 * 60000).toISOString();
  const healthy = sample(1, {
    check: { status: 'healthy', checked_at: checkedAt, next_at: null, failures: 0, restarts: 2 },
  });
  const failing = sample(2, {
    check: { status: 'probe_failed', checked_at: checkedAt, next_at: null, failures: 3, restarts: 0 },
  });
  const stopped = sample(3, { service: 'inactive', desired_state: 'stopped' });
  await fixture(page, [healthy, failing, stopped]);
  await page.goto('/nodes');
  const hint = (node: ManagedNode) =>
    page.locator('[data-node-id="' + node.id + '"]').getByRole('img', { name: /^Туннель/ });
  await expect(hint(healthy)).toHaveAccessibleName(
    'Туннель: работает, проверено 12 мин назад, перезапусков сторожем: 2',
  );
  await expect(hint(failing)).toHaveAccessibleName(
    'Туннель: не ответил, проверено 12 мин назад, неудачных проверок подряд: 3',
  );
  await expect(hint(stopped)).toHaveCount(0);
  await page.goto('/nodes/' + failing.id);
  await expect(page.getByTestId('node-check')).toHaveText(
    'Туннель: не ответил, проверено 12 мин назад, неудачных проверок подряд: 3.',
  );
});

test('service journal shows engine lines, filters problems and reports errors', async ({ page }) => {
  const node = sample(1);
  await fixture(page, [node]);
  let fail = false;
  await page.route('**/api/nodes/' + node.id + '/log', (r) =>
    fail
      ? r.fulfill({ status: 503, json: { error: 'Журнал службы недоступен', code: 'log_unavailable' } })
      : r.fulfill({
          json: {
            entries: [
              { time: '2026-12-04T10:00:00.000Z', priority: 6, message: 'connected to boards' },
              { time: '2026-12-04T10:05:00.000Z', priority: 4, message: 'session took over' },
              { time: '2026-12-04T10:06:00.000Z', priority: 3, message: 'upstream closed' },
            ],
          },
        }),
  );
  await page.goto('/nodes/' + node.id);
  await page.getByRole('button', { name: 'Журнал службы', exact: true }).click();
  const lines = page.getByRole('list', { name: 'Строки журнала службы' }).getByRole('listitem');
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(0)).toContainText('connected to boards');
  await page.getByRole('switch', { name: 'Только ошибки и предупреждения' }).check();
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(1)).toHaveClass(/error/);
  fail = true;
  await page.getByRole('button', { name: 'Обновить', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Журнал службы недоступен. Повторите позже.');
});

test('rare filters are folded and reset appears only when something is filtered', async ({ page }) => {
  await fixture(page, [sample(1), sample(2, { mode: 'l3' })]);
  await page.goto('/nodes');
  const more = page.getByRole('button', { name: 'Ещё фильтры', exact: true });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('combobox', { name: 'Режим', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Сбросить фильтры' })).toHaveCount(0);
  await more.click();
  await choose(page, 'Режим', 'L3');
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Ещё фильтры (1)' })).toBeVisible();
  await choose(page, 'Удалённые ноды', 'Показать вместе с остальными');
  await expect(page.getByRole('button', { name: 'Ещё фильтры (2)' })).toBeVisible();
  await page.getByRole('button', { name: 'Сбросить фильтры' }).click();
  await expect(page.locator('[data-node-id]')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Сбросить фильтры' })).toHaveCount(0);
});

test('on a phone the table fits the screen: transport under the name, state icons and actions visible', async ({
  page,
}) => {
  const check = {
    status: 'healthy' as const,
    checked_at: new Date().toISOString(),
    next_at: null,
    failures: 0,
    restarts: 0,
  };
  await fixture(page, [sample(1, { name: 'Длинное имя ноды на телефоне', transport: 'telemost', check })]);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/nodes');
  const row = page.locator('[data-node-id]').first();
  await expect(row.getByText('Яндекс Телемост', { exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Режим' })).toHaveCount(0);
  await expect(row.getByRole('img', { name: /^Туннель: работает/ })).toBeInViewport();
  await expect(row.getByRole('img', { name: 'Автозапуск включён', exact: true })).toBeInViewport();
  await expect(row.getByRole('link', { name: 'Просмотреть ноду' })).toBeInViewport();
  const wrapper = page.locator('.nodes-table .v-table__wrapper');
  expect(await wrapper.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByRole('columnheader', { name: 'Режим' })).toBeVisible();
  await expect(row.getByText('Яндекс Телемост', { exact: true })).toHaveCount(1);
});
