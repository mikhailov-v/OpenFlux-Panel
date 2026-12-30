import { mockAccounts } from './accounts-fixture';
import { nodeListUrl, nodeListReply } from './node-list-fixture';
import { mockDevice } from './device-fixture';
import { test, expect } from '@playwright/test';
import { jobBody, type SubmittedJob } from './requests';
test.beforeEach(async ({ page }) => {
  await mockDevice(page);
  await mockAccounts(page);
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) => nodeListReply(r, []));
  await page.route('**/api/jobs', (r) => r.fulfill({ json: { jobs: [] } }));
  await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
});
test('Yandex login requires identity confirmation and removes link after cancellation', async ({ page }) => {
  const id = 'c'.repeat(32);
  let phase = 'waiting',
    accepted = 0,
    cancelled = 0;
  await page.route('**/api/yandex', (r) =>
    r.fulfill({ json: { signed_in: accepted > 0, user: { login: 'test' }, busy: false, nodes: [] } }),
  );
  await page.route('**/api/yandex/settings', (r) => r.fulfill({ json: { ok: true } }));
  await page.route('**/api/yandex/login', (r) => r.fulfill({ json: { attempt_id: id, state: 'starting' } }));
  await page.route('**/api/yandex/login/' + id, (r) =>
    r.fulfill({
      json: {
        state: phase,
        link: 'https://passport.yandex.ru/am/push/qrsecure?magic=TEST-SECRET',
        qr: 'data:image/svg+xml;base64,PHN2Zy8+',
        user: { login: 'test', name: 'Test' },
      },
    }),
  );
  await page.route('**/api/yandex/login/' + id + '/accept', (r) => {
    accepted++;
    return r.fulfill({ status: 202, json: { id: 'd'.repeat(32) } });
  });
  await page.route('**/api/yandex/login/' + id + '/cancel', (r) => {
    cancelled++;
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto('/accounts');
  await page.getByRole('link', { name: 'Открыть аккаунт' }).click();
  await page.getByRole('button', { name: 'Войти в Яндекс', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Открыть подтверждение в Яндексе' })).toBeVisible();
  expect(accepted).toBe(0);
  await page.getByRole('button', { name: 'Отменить вход' }).click();
  await expect(page.getByRole('link', { name: 'Открыть подтверждение в Яндексе' })).toHaveCount(0);
  expect(cancelled).toBe(1);
  phase = 'confirmed';
  await page.getByRole('button', { name: 'Войти в Яндекс', exact: true }).click();
  await expect(page.getByText('Подтверждён аккаунт:', { exact: false })).toBeVisible();
  expect(accepted).toBe(0);
  await page.getByRole('button', { name: 'Да, сохранить вход' }).click();
  await expect.poll(() => accepted).toBe(1);
  await expect(page.getByText('Выполнен вход: test')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('automatic creation first checks resource job then creates a node bound to shared account', async ({ page }) => {
  const requests: SubmittedJob[] = [];
  const id = 'c'.repeat(32),
    url = 'https://telemost.yandex.ru/j/12345678901234';
  await page.route('**/api/yandex', (r) =>
    r.fulfill({ json: { signed_in: true, user: { login: 'test' }, busy: false, nodes: [] } }),
  );
  await page.route('**/api/jobs', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { jobs: [] } });
    requests.push(jobBody(r.request()));
    return r.fulfill({ status: 202, json: { id } });
  });
  await page.route('**/api/accounts/yandex/yandex/results/' + id, (r) =>
    r.fulfill({ json: { state: 'succeeded', resource: { url } } }),
  );
  await page.goto('/nodes');
  await page.getByRole('button', { name: 'Добавить ноду' }).click();
  await page.getByLabel('Имя ноды', { exact: true }).fill('Auto meeting');
  await expect(page.getByLabel('Создать ресурс автоматически')).toBeChecked();
  await expect(page.getByLabel('Ссылка на встречу, доску или документ')).toHaveCount(0);
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[0]).toEqual({
    kind: 'yandex.resource',
    account_id: 'yandex',
    transport: 'telemost',
    name: 'Auto meeting',
  });
  expect(requests[1]).toEqual({
    kind: 'node.create',
    transport: 'telemost',
    name: 'Auto meeting',
    url,
    mode: 'l3',
    start: true,
    account_id: 'yandex',
  });
});
test('a preflight failure without an external resource can be retried with a new request key', async ({ page }) => {
  const keys: string[] = [];
  let resources = 0,
    nodes = 0;
  await page.route('**/api/yandex', (r) =>
    r.fulfill({ json: { signed_in: true, user: { login: 'test' }, busy: false, nodes: [] } }),
  );
  await page.route('**/api/jobs', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { jobs: [] } });
    if (jobBody(r.request()).kind === 'yandex.resource') {
      resources++;
      keys.push(r.request().headers()['idempotency-key']!);
    } else nodes++;
    return r.fulfill({ status: 202, json: { id: 'c'.repeat(32) } });
  });
  await page.route('**/api/accounts/yandex/yandex/results/*', (r) =>
    r.fulfill({
      json:
        resources === 1
          ? { state: 'failed', error: 'Проверка входа не прошла' }
          : { state: 'succeeded', resource: { url: 'https://telemost.yandex.ru/j/12345678901234' } },
    }),
  );
  await page.goto('/nodes');
  await page.getByRole('button', { name: 'Добавить ноду' }).click();
  await page.getByLabel('Имя ноды', { exact: true }).fill('Retry');
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Проверка входа не прошла' })).toBeVisible();
  expect(nodes).toBe(0);
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => nodes).toBe(1);
  expect(resources).toBe(2);
  expect(keys[0]).not.toBe(keys[1]);
});

test('Cups creates an owned room before submitting the node, even with a Yandex profile available', async ({
  page,
}) => {
  const account = 'b'.repeat(32),
    job = 'c'.repeat(32);
  const url = 'https://interview.cups.online/live-coding/?room=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  await page.route('**/api/accounts', (route) =>
    route.fulfill({
      json: {
        accounts: [
          { id: account, name: 'Мой Cups', provider: 'cups', configured: true, nodes: [], linked_nodes: [] },
          { id: 'yandex', name: 'Яндекс', provider: 'yandex', signed_in: true, nodes: [], linked_nodes: [] },
        ],
      },
    }),
  );
  const requests: unknown[] = [];
  const keys: string[] = [];
  let results = 0;
  await page.route('**/api/jobs', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { jobs: [] } });
    keys.push(route.request().headers()['idempotency-key']!);
    requests.push(jobBody(route.request()));
    return route.fulfill({ status: 202, json: { id: job } });
  });
  await page.route('**/api/accounts/' + account + '/cups/results/' + job, (route) =>
    route.fulfill({
      json:
        ++results === 1
          ? { state: 'failed', error: 'Проверьте вход', retryable: true }
          : results <= 3
            ? { state: 'failed', error: 'Проверьте комнаты', retryable: false }
            : { state: 'succeeded', resource: { url } },
    }),
  );
  await page.goto('/nodes');
  await page.getByRole('button', { name: 'Добавить ноду' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Имя ноды', { exact: true }).fill('Cups');
  await dialog.locator('.v-select').first().click();
  await page.getByRole('option', { name: 'Cups.online', exact: true }).click();
  await expect(dialog.getByLabel('Создать комнату автоматически')).toBeChecked();
  const create = dialog.getByRole('button', { name: 'Создать ноду', exact: true });
  await create.click();
  await expect(dialog.getByText('Проверьте вход')).toBeVisible();
  await create.click();
  await expect(dialog.getByText('Проверьте комнаты')).toBeVisible();
  await create.click();
  await expect.poll(() => results).toBe(3);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[0]).not.toBe(keys[1]);
  await create.click();
  await expect
    .poll(() => requests)
    .toEqual([
      { kind: 'cups.resource', account_id: account, name: 'Cups' },
      { kind: 'cups.resource', account_id: account, name: 'Cups' },
      { kind: 'node.create', account_id: account, transport: 'cupsonline', name: 'Cups', url, mode: 'l3', start: true },
    ]);
});
