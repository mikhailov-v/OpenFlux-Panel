import { nodeListUrl, nodeListReply } from './node-list-fixture';
import { mockDevice } from './device-fixture';
import { test, expect } from '@playwright/test';
import type { ManagedNode } from '../../shared/models';
import { jobBody, type SubmittedJob } from './requests';
import { mockMaxLogin } from './max-login-fixture';

test.beforeEach(async ({ page }) => {
  await mockDevice(page);
  await page.route('**/api/yandex', (route) => route.fulfill({ json: { signed_in: false, busy: false, nodes: [] } }));
  await page.route('**/api/watchdog', (route) => route.fulfill({ json: { enabled: true, nodes: {} } }));
});

test('mobile node editor, duplicate, confirmed delete, recovery and explicit profile', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    document.addEventListener('copy', () => {
      (window as Window & { copiedLink?: string }).copiedLink = (document.activeElement as HTMLTextAreaElement).value;
    });
  });
  const id = 'c'.repeat(32),
    requests: Record<string, unknown>[] = [];
  const node = {
    id,
    name: 'Проверочная нода',
    transport: 'telemost',
    lifecycle: 'ready',
    service: 'inactive',
    blocked: true,
  } satisfies Partial<ManagedNode>;
  await page.route(nodeListUrl, (route) => nodeListReply(route, [node]));
  await page.route('**/api/jobs', (route) =>
    route.request().method() === 'POST'
      ? (requests.push(jobBody(route.request())), route.fulfill({ status: 202, json: { id: 'd'.repeat(32) } }))
      : route.fulfill({ json: { jobs: [] } }),
  );
  let shares = 0,
    recoveries = 0;
  await page.route('**/api/nodes/' + id, (route) =>
    route.fulfill({
      json: { settings: { transport: 'telemost', mode: 'l3', url: 'https://telemost.yandex.ru/j/12345678901234' } },
    }),
  );
  await page.route('**/api/nodes/' + id + '/share', (route) => {
    shares++;
    return route.fulfill({ json: { link: 'openflux://v1/test-secret', qr: 'data:image/svg+xml;base64,PHN2Zy8+' } });
  });
  await page.route('**/api/nodes/' + id + '/reconcile', (route) => {
    expect(jobBody(route.request())).toEqual({ confirm: id });
    recoveries++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/nodes?status=all');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByText(node.name, { exact: true })).toBeVisible();
  expect(shares).toBe(0);
  await page.getByRole('button', { name: 'Добавить ноду', exact: true }).click();
  await page.getByLabel('Имя ноды', { exact: true }).fill('Вторая нода');
  await page.getByLabel('Ссылка на встречу, доску или документ').fill('https://telemost.yandex.ru/j/12345678901234');
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual({
    kind: 'node.create',
    name: 'Вторая нода',
    transport: 'telemost',
    mode: 'l3',
    url: 'https://telemost.yandex.ru/j/12345678901234',
    start: true,
  });
  await page.getByRole('link', { name: 'Просмотреть ноду', exact: true }).click();
  await page.getByRole('button', { name: 'Копировать', exact: true }).click();
  await expect(page.getByLabel('Ссылка на встречу, доску или документ')).toHaveValue('');
  await page.getByLabel('Ссылка на встречу, доску или документ').fill('https://telemost.yandex.ru/j/12345678901235');
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]?.kind).toBe('node.duplicate');
  expect(requests[1]?.source_id).toBe(id);
  await page.getByRole('button', { name: 'Удалить', exact: true }).click();
  expect(requests.length).toBe(2);
  await page.getByRole('button', { name: 'Подтвердить удаление' }).click();
  await expect.poll(() => requests.length).toBe(3);
  expect(requests[2]).toEqual({ kind: 'node.delete', node_id: id, confirm: id });
  await page.getByRole('button', { name: 'Восстановить управление' }).click();
  await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
  await expect.poll(() => recoveries).toBe(1);
  await page.getByRole('button', { name: 'QR-профиль', exact: true }).click();
  await expect(page.getByLabel('Ссылка OpenFlux')).toHaveCount(0);
  await page.getByRole('button', { name: 'Скопировать ссылку OpenFlux' }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toHaveCount(0);
  const snackbar = page.locator('.profile-copy-snackbar');
  await expect(snackbar.getByRole('status')).toHaveText('Ссылка скопирована');
  await expect(snackbar).toBeVisible();
  const centered = () =>
    page.locator('.profile-copy-snackbar .v-snackbar__wrapper').evaluate((element) => {
      const box = element.getBoundingClientRect();
      return Math.abs((box.left + box.right) / 2 - innerWidth / 2) < 2;
    });
  expect(await centered()).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  expect(await centered()).toBe(true);
  expect(await page.evaluate(() => (window as Window & { copiedLink?: string }).copiedLink)).toBe(
    'openflux://v1/test-secret',
  );
  expect(shares).toBe(1);
  await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a delayed QR response cannot reveal the previous session profile after a new login', async ({ page }) => {
  const id = 'e'.repeat(32);
  let loggedIn = true,
    csrf = 'a'.repeat(64);
  await page.route('**/api/session', (route) =>
    route.fulfill({ json: { logged_in: loggedIn, password_set: true, csrf } }),
  );
  await page.route('**/api/jobs', (route) => route.fulfill({ json: { jobs: [] } }));
  await page.route('**/api/logout', (route) => {
    loggedIn = false;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/login', (route) => {
    loggedIn = true;
    csrf = 'b'.repeat(64);
    return route.fulfill({ json: { ok: true, csrf } });
  });
  await page.route(nodeListUrl, (route) =>
    nodeListReply(route, [{ id, name: 'Test', transport: 'telemost', lifecycle: 'ready', service: 'inactive' }]),
  );
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  await page.route('**/api/nodes/' + id + '/share', async (route) => {
    started = true;
    await delayed;
    await route.fulfill({ json: { link: 'openflux://v1/old-secret', qr: 'data:image/svg+xml;base64,PHN2Zy8+' } });
  });
  const login = async () => {
    await page.getByLabel('Пароль панели').fill('ui-test-password');
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Ноды', exact: true })).toBeVisible();
  };
  await page.goto('/nodes?status=all');
  await expect(page.getByRole('heading', { name: 'Ноды', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'QR-профиль', exact: true }).click();
  await expect.poll(() => started).toBe(true);
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await login();
  release();
  await page.waitForResponse('**/api/nodes/' + id + '/share');
  await expect(page.getByLabel('Ссылка OpenFlux')).toHaveCount(0);
});

test('MAX form uses separate accounts and L3; profile exposes only client fields; legacy is explained', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    document.addEventListener('copy', () => {
      (window as Window & { copiedProfileValue?: string }).copiedProfileValue = (
        document.activeElement as HTMLTextAreaElement
      ).value;
    });
  });
  const id = 'f'.repeat(32),
    requests: Record<string, unknown>[] = [];
  await page.route('**/api/session', (route) =>
    route.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route('**/api/jobs', (route) =>
    route.request().method() === 'POST'
      ? (requests.push(jobBody(route.request())), route.fulfill({ status: 202, json: { id: 'a'.repeat(32) } }))
      : route.fulfill({ json: { jobs: [] } }),
  );
  await page.route(nodeListUrl, (route) =>
    nodeListReply(route, [{ id, name: 'MAX home', transport: 'oneme', lifecycle: 'ready', service: 'inactive' }]),
  );
  await page.route('**/api/nodes/' + id + '/share', (route) =>
    route.fulfill({
      json: {
        kind: 'max',
        uid: '101',
        uid_qr: 'data:image/svg+xml;base64,PHN2Zy8+',
        client_token: 'CLIENT-SECRET',
        key: 'CHANNEL-SECRET',
        token_qr: 'data:image/svg+xml;base64,PHN2Zy8+',
        key_qr: 'data:image/svg+xml;base64,PHN2Zy8+',
      },
    }),
  );
  await page.goto('/nodes?status=all');
  await page.getByRole('button', { name: 'Добавить ноду', exact: true }).click();
  await page.getByLabel('Имя ноды', { exact: true }).fill('New MAX');
  await page
    .locator('.v-select')
    .filter({ has: page.getByRole('combobox', { name: 'Транспорт', exact: true }) })
    .click();
  await page.getByRole('option', { name: 'MAX', exact: true }).click();
  await expect(page.getByLabel('Ссылка на встречу, доску или документ')).toHaveCount(0);
  await page.getByLabel('Ввести токены вручную').check();
  await page.getByLabel('viewerId серверного аккаунта').fill('101');
  await page.getByLabel('Токен серверного аккаунта MAX').fill('s'.repeat(120));
  await page.getByLabel('Токен клиентского аккаунта MAX').fill('c'.repeat(120));
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual({
    kind: 'node.create',
    name: 'New MAX',
    transport: 'oneme',
    url: '',
    mode: 'l3',
    start: true,
    max: { server_uid: '101', server_token: 's'.repeat(120), client_token: 'c'.repeat(120) },
  });
  await page.getByRole('button', { name: 'QR-профиль', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveCount(0);
  await expect(page.getByLabel('Ссылка OpenFlux')).toHaveCount(0);
  await page.getByRole('button', { name: 'Скопировать viewerId' }).click();
  await expect(page.locator('.profile-copy-snackbar').getByRole('status')).toHaveText('viewerId скопирован');
  expect(await page.evaluate(() => (window as Window & { copiedProfileValue?: string }).copiedProfileValue)).toBe(
    '101',
  );
  await page.getByRole('button', { name: 'Скопировать клиентский токен MAX' }).click();
  await expect(page.locator('.profile-copy-snackbar').getByRole('status')).toHaveText('Токен скопирован');
  expect(await page.evaluate(() => (window as Window & { copiedProfileValue?: string }).copiedProfileValue)).toBe(
    'CLIENT-SECRET',
  );
  await page.getByRole('button', { name: 'Скопировать ключ подключения' }).click();
  await expect(page.locator('.profile-copy-snackbar').getByRole('status')).toHaveText('Ключ скопирован');
  expect(await page.evaluate(() => (window as Window & { copiedProfileValue?: string }).copiedProfileValue)).toBe(
    'CHANNEL-SECRET',
  );
  await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Скопировать ключ подключения' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a non-default Yandex profile owns both the new resource and its node', async ({ page }) => {
  const id = 'b'.repeat(32),
    job = 'c'.repeat(32),
    url = 'https://telemost.yandex.ru/j/12345678901234';
  const accounts = [
    { id: 'yandex', provider: 'yandex', name: 'Первый', signed_in: true },
    { id, provider: 'yandex', name: 'Рабочий', signed_in: true },
    { id: 'd'.repeat(32), provider: 'max', name: 'Профиль MAX', configured: true },
  ];
  await page.route('**/api/accounts', (r) => r.fulfill({ json: { accounts } }));
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'e'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) => nodeListReply(r, []));
  const bodies: SubmittedJob[] = [];
  await page.route('**/api/jobs', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({ json: { jobs: [] } })
      : (bodies.push(jobBody(r.request())), r.fulfill({ status: 202, json: { id: job } })),
  );
  await page.route('**/api/accounts/' + id + '/yandex/results/' + job, (r) =>
    r.fulfill({ json: { state: 'succeeded', resource: { url } } }),
  );
  await page.goto('/nodes');
  await page.getByRole('button', { name: 'Добавить ноду' }).click();
  await page.getByLabel('Имя ноды', { exact: true }).fill('Отдельная нода');
  await page
    .locator('.v-select')
    .filter({ has: page.getByRole('combobox', { name: 'Аккаунт Яндекса' }) })
    .click();
  await expect(page.getByRole('option', { name: 'Профиль MAX' })).toHaveCount(0);
  await page.getByRole('option', { name: 'Рабочий', exact: true }).click();
  await expect(page.getByLabel('Создать ресурс автоматически')).toBeChecked();
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[0]).toMatchObject({ kind: 'yandex.resource', account_id: id });
  expect(bodies[1]).toMatchObject({ kind: 'node.create', account_id: id, url });
});

test('adding MAX profiles returns to the draft and separates server and client choices', async ({ page }) => {
  // Use the real preview account API, with only engine availability and node submission simulated.
  await page.route('**/api/accounts', (r) => r.continue());
  // Phones unique to this test: other tests leave their MAX accounts in the shared preview server.
  await mockMaxLogin(page, (phone) => (phone.endsWith('01') ? '12345' : '67890'));
  await page.goto('/nodes');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить ноду' }).click();
  await page.getByLabel('Имя ноды', { exact: true }).fill('Черновик MAX');
  await page
    .locator('.v-select')
    .filter({ has: page.getByRole('combobox', { name: 'Транспорт', exact: true }) })
    .click();
  await page.getByRole('option', { name: 'MAX', exact: true }).click();
  for (const [role, phone, otherPhone] of [
    ['Серверный', '+79995550101', '+79995550102'],
    ['Клиентский', '+79995550102', '+79995550101'],
  ] as const) {
    await page.getByRole('button', { name: 'Добавить аккаунт MAX' }).click();
    await expect(page).toHaveURL(/\/accounts$/);
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Название аккаунта')).toHaveCount(0);
    await dialog.getByLabel('Номер телефона').fill(phone);
    await dialog.getByRole('button', { name: 'Получить код' }).click();
    await dialog.getByLabel('Код из СМС или сообщения MAX').fill('123456');
    await dialog.getByRole('button', { name: 'Подтвердить' }).click();
    await expect(page.getByText('Вход сохранён')).toBeVisible();
    await page.getByRole('link', { name: 'Вернуться к ноде' }).click();
    await expect(page.getByLabel('Имя ноды', { exact: true })).toHaveValue('Черновик MAX');
    await page
      .locator('.v-select')
      .filter({
        has: page.getByRole('combobox', {
          name: role + ' аккаунт MAX',
          exact: true,
        }),
      })
      .click();
    await expect(page.getByRole('option', { name: 'MAX · ' + otherPhone.slice(-4), exact: false })).toHaveCount(0);
    await page.getByRole('option', { name: new RegExp('MAX · ' + phone.slice(-4)) }).click();
  }
  let submitted: SubmittedJob | undefined;
  await page.route('**/api/jobs', (r) =>
    r.request().method() === 'GET'
      ? r.fallback()
      : ((submitted = jobBody(r.request())), r.fulfill({ status: 202, json: { id: 'd'.repeat(32) } })),
  );
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => submitted?.kind).toBe('node.create');
  expect(submitted!.max_accounts!.server).toMatch(/^[0-9a-f]{32}$/);
  expect(submitted!.max_accounts!.client).toMatch(/^[0-9a-f]{32}$/);
  expect(submitted!.max_accounts!.server).not.toBe(submitted!.max_accounts!.client);
  expect(submitted).not.toHaveProperty('max');
});

test('editing an existing Yandex node preserves its binding and supports explicit detachment', async ({ page }) => {
  const node = 'c'.repeat(32),
    profile = 'b'.repeat(32),
    url = 'https://telemost.yandex.ru/j/12345678901234';
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route('**/api/accounts', (r) =>
    r.fulfill({ json: { accounts: [{ id: profile, name: 'Рабочий', provider: 'yandex', signed_in: true }] } }),
  );
  await page.route(nodeListUrl, (r) =>
    nodeListReply(r, [{ id: node, name: 'Дом', transport: 'telemost', lifecycle: 'ready', service: 'inactive' }]),
  );
  await page.route('**/api/nodes/' + node, (r) =>
    r.fulfill({ json: { settings: { account_id: profile, url, mode: 'l4' } } }),
  );
  const jobs: SubmittedJob[] = [];
  await page.route('**/api/jobs', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({ json: { jobs: [] } })
      : (jobs.push(jobBody(r.request())), r.fulfill({ status: 202, json: { id: 'e'.repeat(32) } })),
  );
  await page.goto('/nodes/' + node);
  for (const detach of [false, true]) {
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await expect(page.getByLabel('Ссылка на встречу, доску или документ')).toHaveValue(url);
    await expect(
      page
        .getByRole('dialog')
        .locator('.v-select')
        .filter({ has: page.getByRole('combobox', { name: 'Аккаунт Яндекса' }) }),
    ).toContainText('Рабочий');
    if (detach) {
      await page
        .locator('.v-select')
        .filter({ has: page.getByRole('combobox', { name: 'Аккаунт Яндекса' }) })
        .click();
      await page.getByRole('option', { name: 'Без профиля · готовая ссылка' }).click();
    }
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect.poll(() => jobs.length).toBe(detach ? 2 : 1);
    expect(jobs.at(-1)).toEqual({
      kind: 'node.configure',
      node_id: node,
      url,
      mode: 'l4',
      account_id: detach ? null : profile,
    });
  }
});

test('Mail.ru node selector accepts only configured profiles of its service', async ({ page }) => {
  const id = 'c'.repeat(32);
  const accounts = [
    { id, provider: 'mailru', name: 'Почта для документов', configured: true },
    { id: 'b'.repeat(32), provider: 'mailru', name: 'Другая почта', configured: true },
    { id: 'e'.repeat(32), provider: 'mailru', name: 'Без cookies', configured: false },
    { id: 'yandex', provider: 'yandex', name: 'Основной Яндекс', signed_in: true },
    { id: 'f'.repeat(32), provider: 'max', name: 'Профиль MAX', configured: true },
  ];
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route('**/api/accounts', (r) => r.fulfill({ json: { accounts } }));
  await page.route(nodeListUrl, (r) => nodeListReply(r, []));
  let job: unknown;
  await page.route('**/api/jobs', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({ json: { jobs: [] } })
      : ((job = jobBody(r.request())), r.fulfill({ status: 202, json: { id: 'b'.repeat(32) } })),
  );
  await page.goto('/nodes');
  await page.getByRole('button', { name: 'Добавить ноду' }).click();
  await page.getByLabel('Имя ноды', { exact: true }).fill('Почта');
  await page
    .locator('.v-select')
    .filter({ has: page.getByRole('combobox', { name: 'Транспорт', exact: true }) })
    .click();
  await page.getByRole('option', { name: 'Mail.ru Docs', exact: true }).click();
  const url = 'https://cloud.mail.ru/public/QA/Document';
  await page.getByLabel('Публичная ссылка на документ Mail.ru').fill(url);
  await expect(page.getByRole('button', { name: 'Создать ноду' })).toBeDisabled();
  await expect(page.getByLabel('Аккаунт Яндекса')).toHaveCount(0);
  await page
    .locator('.v-select')
    .filter({ has: page.getByRole('combobox', { name: 'Аккаунт Mail.ru', exact: true }) })
    .click();
  await expect(page.getByRole('option')).toHaveCount(2);
  await page.getByRole('option', { name: 'Почта для документов', exact: true }).click();
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect
    .poll(() => job)
    .toEqual({ kind: 'node.create', name: 'Почта', mode: 'l3', start: true, transport: 'mailru', url, account_id: id });
});

test('Mail.ru auto-creation verifies the selected account document before submitting the node', async ({ page }) => {
  const account = 'c'.repeat(32),
    job = 'd'.repeat(32),
    url = 'https://cloud.mail.ru/public/Ab/Cd';
  const requests: Record<string, unknown>[] = [];
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route('**/api/accounts', (r) =>
    r.fulfill({ json: { accounts: [{ id: account, provider: 'mailru', name: 'Облако', configured: true }] } }),
  );
  await page.route(nodeListUrl, (r) => nodeListReply(r, []));
  await page.route('**/api/jobs', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { jobs: [] } });
    requests.push(jobBody(r.request()));
    return r.fulfill({ status: 202, json: { id: job } });
  });
  await page.route('**/api/accounts/' + account + '/mailru/results/' + job, (r) =>
    r.fulfill({ json: { state: 'succeeded', resource: { url } } }),
  );
  await page.goto('/nodes');
  await page.getByRole('button', { name: 'Добавить ноду' }).click();
  await page.getByLabel('Имя ноды', { exact: true }).fill('Тест');
  await page
    .locator('.v-select')
    .filter({ has: page.getByRole('combobox', { name: 'Транспорт', exact: true }) })
    .click();
  await page.getByRole('option', { name: 'Mail.ru Docs', exact: true }).click();
  await expect(page.getByLabel('Создать документ автоматически')).toBeChecked();
  await expect(page.getByLabel('Публичная ссылка на документ Mail.ru')).toHaveCount(0);
  await page.getByRole('button', { name: 'Создать ноду', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[0]).toEqual({ kind: 'mailru.resource', account_id: account, name: 'Тест' });
  expect(requests[1]).toMatchObject({ kind: 'node.create', account_id: account, url });
});
