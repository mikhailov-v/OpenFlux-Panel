import { nodeListUrl, nodeListReply } from './node-list-fixture';
import { mockDevice } from './device-fixture';
import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await mockDevice(page);
  await page.route('**/api/yandex', (route) => route.fulfill({ json: { signed_in: false, busy: false, nodes: [] } }));
  await page.route('**/api/watchdog', (route) => route.fulfill({ json: { enabled: true, nodes: {} } }));
});

test('mobile preview: empty registry, two instances, error and retry', async ({ page }) => {
  const errors: string[] = [];
  const external: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (!request.url().startsWith('http://127.0.0.1:18083/')) external.push(request.url());
  });
  await page.goto('/nodes');
  await expect(page.getByRole('heading', { name: 'OpenFlux Panel', exact: true })).toBeVisible();
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Нод пока нет', exact: true })).toBeVisible();
  await expect(page).toHaveTitle('Ноды — OpenFlux Panel');
  await expect(page.locator('.v-application.v-theme--dark')).toBeVisible();
  let failed = false;
  await page.route(nodeListUrl, (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: 'temporary' } })
      : nodeListReply(route, [
          { id: 'a'.repeat(32), name: 'Телемост дома', transport: 'telemost', desired_state: 'stopped' },
          { id: 'b'.repeat(32), name: 'Телемост для поездок', transport: 'telemost', desired_state: 'stopped' },
        ]),
  );
  await page.goto('/nodes?status=all');
  await expect(page.locator('[data-node-id]')).toHaveCount(2);
  await expect(page.getByText('Телемост для поездок', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: 'test-results/mobile-dark.png', fullPage: true });
  failed = true;
  await page.getByRole('button', { name: 'Обновить' }).click();
  await expect(page.getByText('Не удалось загрузить данные страницы.', { exact: false })).toBeVisible();
  failed = false;
  await page.getByRole('button', { name: 'Обновить' }).click();
  await expect(page.getByText('Не удалось загрузить данные страницы.', { exact: false })).toHaveCount(0);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.reload();
  await expect(page.locator('.v-application.v-theme--dark')).toBeVisible();
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page.getByRole('heading', { name: 'Вход в панель' })).toBeVisible();
  await expect(page.locator('[data-node-id]')).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(external).toEqual([]);
});

test('a delayed response from the previous session cannot restore its jobs after logout', async ({ page }) => {
  await page.goto('/nodes');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Нод пока нет', exact: true })).toBeVisible();
  let release!: () => void, started!: () => void, finished!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const intercepted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const completed = new Promise<void>((resolve) => {
    finished = resolve;
  });
  let first = true;
  await page.route('**/api/jobs', async (route) => {
    if (!first) {
      await route.continue();
      return;
    }
    first = false;
    started();
    await blocked;
    await route.fulfill({
      json: { jobs: [{ id: 'a'.repeat(32), kind: 'engine.install', state: 'failed', progress: 'operation_failed' }] },
    });
    finished();
  });
  await page.getByRole('button', { name: 'Обновить', exact: true }).click();
  await intercepted;
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Нод пока нет', exact: true })).toBeVisible();
  release();
  await completed;
  await expect(page.getByRole('heading', { name: 'Задания', exact: true })).toHaveCount(0);
});
test('settings page checks password confirmation, reports a wrong current password and signs out after change', async ({
  page,
}) => {
  let calls = 0;
  await page.route('**/api/password', (route) => {
    calls++;
    const body = route.request().postDataJSON() as { new_password: string };
    expect(route.request().headers()['x-csrf-token']).toMatch(/^[a-f0-9]{64}$/);
    expect(body.new_password).toBe('new-panel-password');
    return route.fulfill(
      calls === 1 ? { status: 403, json: { code: 'invalid_password' } } : { status: 200, json: { ok: true } },
    );
  });
  await page.goto('/nodes');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.getByRole('button', { name: 'Открыть меню' }).click();
  await page.getByRole('link', { name: 'Настройки', exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole('heading', { name: 'Настройки', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByLabel('Текущий пароль').fill('wrong');
  await page.getByLabel('Новый пароль', { exact: true }).fill('new-panel-password');
  await page.getByLabel('Повторите новый пароль').fill('different');
  await expect(page.getByRole('button', { name: 'Сменить пароль' })).toBeDisabled();
  await page.getByLabel('Повторите новый пароль').fill('new-panel-password');
  await page.getByRole('button', { name: 'Сменить пароль' }).click();
  await expect(page.getByText('Текущий пароль неверен.')).toBeVisible();
  await expect(page.getByLabel('Текущий пароль')).toHaveValue('');
  await page.getByLabel('Текущий пароль').fill('ui-test-password');
  await page.getByRole('button', { name: 'Сменить пароль' }).click();
  await expect(page.getByRole('heading', { name: 'Вход в панель' })).toBeVisible();
  expect(calls).toBe(2);
});

test('settings download a backup after the password and show the panel version', async ({ page }) => {
  await page.goto('/nodes');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Нод пока нет', exact: true })).toBeVisible();
  await page.goto('/settings');
  await expect(page.getByTestId('panel-version')).toHaveText(/^Версия \d+\.\d+\.\d+[\w.-]*(, сборка [0-9a-f]{7})?\.$/);
  for (const [label, expected] of [
    ['Панель (MIT)', 'Permission is hereby granted'],
    ['OpenFlux (GPL-3.0) и другие лицензии', 'Apache License'],
  ] as const) {
    const link = page.getByRole('link', { name: label });
    const response = await page.request.get((await link.getAttribute('href'))!);
    expect(response.ok()).toBe(true);
    expect(response.headers()['content-type']).toContain('text/plain');
    expect(await response.text()).toContain(expected);
  }
  const backup = page.getByRole('region', { name: 'Резервная копия' });
  await expect(backup.getByRole('button', { name: 'Скачать архив' })).toBeDisabled();
  await backup.getByLabel('Пароль панели').fill('wrong-password');
  await backup.getByRole('button', { name: 'Скачать архив' }).click();
  await expect(backup.getByText('Неверный пароль.', { exact: true })).toBeVisible();
  await expect(backup.getByLabel('Пароль панели')).toHaveValue('');
  await backup.getByLabel('Пароль панели').fill('ui-test-password');
  const download = page.waitForEvent('download');
  await backup.getByRole('button', { name: 'Скачать архив' }).click();
  expect((await download).suggestedFilename()).toMatch(/^openflux-panel-backup-\d{8}-\d{4}\.tar\.gz$/);
  await expect(backup.getByRole('status')).toContainText('сохранён в папку загрузок');
});

test('settings show a newer panel version, check on demand and turn the daily check off', async ({ page }) => {
  const sent: unknown[] = [];
  let update = {
    enabled: true,
    current: '0.3.0',
    checked_at: '2026-12-09T09:00:00Z',
    latest: { version: '0.4.0', date: '2026-12-15', notes: 'Первая строка\nВторая строка' },
    available: true,
    failed: false,
  };
  await page.route('**/api/panel/updates', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: update });
    const body = r.request().postDataJSON() as { enabled: boolean };
    sent.push(body);
    update = { ...update, enabled: body.enabled };
    return r.fulfill({ json: update });
  });
  await page.route('**/api/panel/updates/check', (r) => {
    sent.push('check');
    update = { ...update, latest: { ...update.latest, version: '0.3.0' }, available: false };
    return r.fulfill({ json: update });
  });
  await page.goto('/nodes');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Нод пока нет', exact: true })).toBeVisible();
  await page.goto('/settings');
  const about = page.getByRole('region', { name: 'О панели' });
  const alert = about.getByRole('alert').filter({ hasText: 'Доступна версия 0.4.0' });
  await expect(alert).toContainText('Выпущена 15.12.2026.');
  await expect(alert).toContainText('Первая строка');
  await about.getByRole('button', { name: 'Проверить сейчас', exact: true }).click();
  await expect(alert).toHaveCount(0);
  await expect(about.getByText('установлена последняя версия', { exact: false })).toBeVisible();
  const toggle = about.getByRole('switch', { name: 'Раз в сутки проверять, вышла ли новая версия панели' });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(about.getByText('Ежедневная проверка выключена.', { exact: false })).toBeVisible();
  expect(sent).toEqual(['check', { enabled: false }]);
});

test('panel installation requires confirmation and reconnects after restart', async ({ page }) => {
  let started = false,
    polls = 0;
  await page.route('**/api/panel/updates', (r) => {
    if (started && ++polls === 1) return r.abort();
    return r.fulfill({
      json: {
        enabled: true,
        current: started ? '0.4.0' : '0.3.0',
        checked_at: null,
        failed: false,
        available: !started,
        can_install: true,
        latest: { version: '0.4.0', date: null, notes: '' },
        installation: started ? { version: '0.4.0', stage: 'done' } : undefined,
      },
    });
  });
  await page.route('**/api/panel/updates/install', (r) => {
    expect(r.request().postDataJSON()).toEqual({ version: '0.4.0', password: 'ui-test-password' });
    started = true;
    return r.fulfill({ status: 202, json: { version: '0.4.0', stage: 'downloading' } });
  });
  await page.goto('/nodes');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Нод пока нет', exact: true })).toBeVisible();
  await page.goto('/settings');
  const about = page.getByRole('region', { name: 'О панели' });
  const start = about.getByRole('button', { name: 'Обновить панель' });
  await start.click();
  const confirm = about.getByRole('button', { name: 'Установить 0.4.0' });
  await expect(confirm).toBeDisabled();
  await about.getByRole('button', { name: 'Отмена' }).click();
  expect(started).toBe(false);
  await start.click();
  await about.getByLabel('Пароль панели').fill('ui-test-password');
  await confirm.click();
  await expect(about).toContainText('Скачиваем и проверяем');
  await expect(about).toContainText('Ждём подключения');
  await expect(about).toContainText('Панель обновлена до версии 0.4.0');
  await expect(start).toHaveCount(0);
});
