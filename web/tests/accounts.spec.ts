import { accountsUrl, accountReply } from './panel-list-fixture';
import { test, expect } from '@playwright/test';
import { jobBody } from './requests';
import { mockMaxLogin } from './max-login-fixture';

test('MAX account dialog opens a server browser when the direct code request needs CAPTCHA', async ({ page }) => {
  let clicks = 0;
  let frames = 0;
  let clientMaxRequests = 0;
  page.on('request', (request) => {
    if (request.url().startsWith('https://web.max.ru/')) clientMaxRequests++;
  });
  await page.route('**/api/accounts/*/max/login/start', (route) =>
    route.fulfill({
      json: {
        stage: 'captcha_required',
        phone: '+79991234567',
      },
    }),
  );
  await page.route('**/api/accounts/*/max/web/start', (route) => {
    expect((route.request().postDataJSON() as { phone: string }).phone).toBe('+79991234567');
    return route.fulfill({
      json: {
        attempt: 'a0f33664-bf2b-47bd-8fbd-14ea01126724',
        width: 760,
        height: 750,
      },
    });
  });
  await page.route('**/api/accounts/*/max/web/input', (route) => {
    const body = route.request().postDataJSON() as { action: { kind: string } };
    if (body.action.kind === 'click') clicks++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/accounts/*/max/web/frame', async (route) => {
    frames++;
    if (frames === 1) return route.fulfill({ json: { stage: 'loading' } });
    if (!clicks)
      return route.fulfill({
        json: {
          stage: 'waiting',
          image:
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9l5v0AAAAASUVORK5CYII=',
        },
      });
    const url = route.request().url().replace('/max/web/frame', '/max');
    const stored = await route.fetch({
      url,
      method: 'PUT',
      postData: JSON.stringify({ token: 'Q'.repeat(150), viewer_id: '987654321' }),
    });
    expect(stored.status()).toBe(200);
    return route.fulfill({ json: { stage: 'done' } });
  });
  await page.goto('/accounts');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить аккаунт', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('.v-select').click();
  await page.getByRole('option', { name: 'MAX', exact: true }).click();
  await dialog.getByLabel('Номер телефона').fill('+79991234567');
  await dialog.getByRole('button', { name: 'Получить код' }).click();
  await expect(dialog.getByAltText('Сайт MAX в браузере сервера')).toBeVisible();
  await expect(dialog.getByLabel('Код из СМС или сообщения MAX')).toHaveCount(0);
  await dialog.getByAltText('Сайт MAX в браузере сервера').click();
  await expect(page.getByText('Вход сохранён')).toBeVisible({ timeout: 10000 });
  await expect(page.getByText('viewerId: 987654321')).toBeVisible();
  expect(frames).toBeGreaterThan(1);
  expect(clientMaxRequests).toBe(0);
});

test('the MAX server browser asks for one frame at a time however fast the owner types', async ({ page }) => {
  const image =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9l5v0AAAAASUVORK5CYII=';
  let open = 0;
  let most = 0;
  let frames = 0;
  let keys = 0;
  await page.route('**/api/accounts/*/max/login/start', (route) =>
    route.fulfill({ json: { stage: 'captcha_required', phone: '+79991234567' } }),
  );
  await page.route('**/api/accounts/*/max/web/start', (route) =>
    route.fulfill({ json: { attempt: 'a0f33664-bf2b-47bd-8fbd-14ea01126724', width: 760, height: 750 } }),
  );
  await page.route('**/api/accounts/*/max/web/input', (route) => {
    keys++;
    return route.fulfill({ json: { ok: true } });
  });
  // Counted as the page sends and gets them: route handlers may run one at a time.
  const isFrame = (url: string) => url.endsWith('/max/web/frame');
  page.on('request', (request) => {
    if (!isFrame(request.url())) return;
    frames++;
    most = Math.max(most, ++open);
  });
  const finished = (request: { url: () => string }) => {
    if (isFrame(request.url())) open--;
  };
  page.on('requestfinished', finished);
  page.on('requestfailed', finished);
  // A slow board: each screenshot takes a while.
  await page.route('**/api/accounts/*/max/web/frame', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return route.fulfill({ json: { stage: 'waiting', image } });
  });
  await page.goto('/accounts');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить аккаунт', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('.v-select').click();
  await page.getByRole('option', { name: 'MAX', exact: true }).click();
  await dialog.getByLabel('Номер телефона').fill('+79991234567');
  await dialog.getByRole('button', { name: 'Получить код' }).click();
  const viewer = dialog.getByRole('application', { name: 'Браузер MAX на сервере' });
  await expect(dialog.getByAltText('Сайт MAX в браузере сервера')).toBeVisible();
  await viewer.focus();
  // Keys arrive while frames are on their way.
  for (const key of '1234567890') {
    await page.keyboard.press(key);
    await page.waitForTimeout(300);
  }
  await expect.poll(() => keys).toBe(10);
  const before = frames;
  // Typing brings the next frame sooner, and the regular frames go on afterwards.
  await expect.poll(() => frames, { timeout: 5000 }).toBeGreaterThan(before + 1);
  expect(most).toBe(1);
});

test('account table manages independent Yandex, MAX and Mail.ru profiles through the local API', async ({ page }) => {
  test.setTimeout(90000);
  await page.goto('/accounts');
  await mockMaxLogin(page, () => '12345');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const add = page.getByRole('button', { name: 'Добавить аккаунт', exact: true });
  const dialog = page.getByRole('dialog');
  const rows = page.locator('[data-account-id]');
  const yandex = 'Яндекс для теста';
  await add.click();
  await dialog.locator('.v-select').click();
  await page.getByRole('option', { name: 'Mail.ru', exact: true }).click();
  await dialog.getByLabel('Название аккаунта').fill('Почта для документов');
  await dialog.getByRole('button', { name: 'Создать аккаунт' }).click();
  await expect(page).toHaveURL(/\/accounts\/[a-f0-9]{32}$/);
  await page.getByRole('button', { name: 'Настроить Mail.ru' }).click();
  await dialog.getByRole('button', { name: 'Загрузить cookies вручную' }).click();
  await expect(dialog.getByRole('link', { name: 'Облако Mail.ru' })).toHaveAttribute('href', 'https://cloud.mail.ru/');
  const mpop = dialog.getByLabel('Значение Mpop');
  await mpop.fill('Mpop=wrong-format');
  await expect(dialog.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
  await mpop.fill('TEST_SESSION_RAW');
  const sdcs = dialog.getByLabel('Значение sdcs (если есть)');
  await expect(dialog.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  await sdcs.fill('sdcs=wrong-format');
  await expect(dialog.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
  await sdcs.fill('TEST_CLOUD_SESSION');
  const request = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/mailru'));
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  expect(((await request).postDataJSON() as { cookies: string }).cookies.split('\n')).toEqual([
    '.mail.ru\tTRUE\t/\tTRUE\t0\tMpop\tTEST_SESSION_RAW',
    '.cloud.mail.ru\tTRUE\t/\tTRUE\t0\tsdcs\tTEST_CLOUD_SESSION',
  ]);
  await expect(page.getByText('Cookies сохранены')).toBeVisible();
  await page.getByRole('button', { name: 'Настроить Mail.ru' }).click();
  await dialog.getByRole('button', { name: 'Загрузить cookies вручную' }).click();
  await expect(mpop).toBeEmpty();
  await expect(sdcs).toBeEmpty();
  await dialog.getByLabel('У меня есть файл cookies.txt (Netscape)').check();
  await dialog.getByLabel('Cookies Mail.ru в формате Netscape').fill('.mail.ru\tTRUE\t/\tTRUE\t0\tMpop\tTEST_SESSION');
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Cookies сохранены')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('TEST_SESSION');
  await page.getByRole('button', { name: 'Удалить аккаунт' }).click();
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(page).toHaveURL(/\/accounts$/);
  await expect(rows.filter({ hasText: 'Почта для документов' })).toHaveCount(0);
  await add.click();
  await dialog.getByLabel('Название аккаунта').fill(yandex);
  await dialog.getByRole('button', { name: 'Создать аккаунт' }).click();
  await expect(page).toHaveURL(/\/accounts\/[a-f0-9]{32}$/);
  await expect(page.getByRole('heading', { name: yandex, exact: true })).toHaveCount(1);
  await expect(page.getByRole('region', { name: 'Управление входом в Яндекс' })).toBeVisible();
  await expect(page.locator('section[aria-label="Страница аккаунта"] > .v-card')).toHaveCount(2);
  await expect(page.getByRole('heading', { name: 'Ноды, использующие аккаунт (0)' })).toBeVisible();
  await page.getByRole('link', { name: 'К списку аккаунтов' }).click();
  const yRow = rows.filter({ hasText: yandex }),
    yId = await yRow.getAttribute('data-account-id');
  expect(yId).toMatch(/^[a-f0-9]{32}$/);
  await yRow.getByRole('link', { name: 'Открыть аккаунт' }).click();
  let job: unknown;
  await page.route('**/api/jobs', (r) => {
    if (r.request().method() === 'GET') return r.fallback();
    job = jobBody(r.request());
    return r.fulfill({ status: 202, json: { id: 'a'.repeat(32) } });
  });
  await page.getByRole('button', { name: 'Загрузить cookies вручную' }).click();
  await page.getByLabel('Cookies аккаунта в формате Netscape').fill('example');
  await page.getByRole('button', { name: 'Проверить и сохранить cookies' }).click();
  await expect.poll(() => job).toEqual({ kind: 'yandex.upload', account_id: yId, cookies: 'example' });

  await page.getByRole('link', { name: 'К списку аккаунтов' }).click();
  await add.click();
  await dialog.locator('.v-select').click();
  await page.getByRole('option', { name: 'MAX', exact: true }).click();
  await expect(dialog.getByLabel('Название аккаунта')).toHaveCount(0);
  await dialog.getByLabel('Номер телефона').fill('+79991234567');
  await dialog.getByRole('button', { name: 'Получить код' }).click();
  await dialog.getByLabel('Код из СМС или сообщения MAX').fill('123456');
  await dialog.getByRole('button', { name: 'Подтвердить' }).click();
  await expect(page.getByText('Вход сохранён')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'MAX · 4567' })).toBeVisible();
  await expect(page.getByText('viewerId: 12345')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('T'.repeat(150));
  await page.getByRole('button', { name: 'Переименовать' }).click();
  await dialog.getByLabel('Название аккаунта').fill('Переименованный MAX');
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Переименованный MAX' })).toBeVisible();
  await page.getByRole('link', { name: 'К списку аккаунтов' }).click();
  const renamed = rows.filter({ hasText: 'Переименованный MAX' });
  await page.getByRole('textbox', { name: 'Найти аккаунт', exact: true }).fill('Переименованный');
  await expect(rows).toHaveCount(1);
  await renamed.getByRole('link', { name: 'Открыть аккаунт' }).click();
  const logout = page.getByRole('button', { name: 'Выйти из MAX' });
  await logout.click();
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(page.getByText('viewerId: 12345')).toBeVisible();
  await page.route('**/api/accounts/*/logout', (route) => {
    const body = route.request().postDataJSON() as { local_only?: boolean };
    if (body.local_only) return route.continue();
    return route.fulfill({ status: 502, json: { code: 'max_logout_unconfirmed', error: 'MAX не подтвердил выход.' } });
  });
  await logout.click();
  await expect(dialog).toContainText('завершение своей сессии MAX');
  await dialog.getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('MAX не подтвердил выход');
  await expect(dialog.getByRole('button', { name: 'Повторить' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Удалить только из панели' }).click();
  await expect(page.getByText('Нужен вход по номеру телефона')).toBeVisible();
  await expect(page.getByText('viewerId: 12345')).toHaveCount(0);
  await expect(logout).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Настроить MAX' })).toBeEnabled();
  await page.getByRole('button', { name: 'Удалить аккаунт' }).click();
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(rows).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Найти аккаунт', exact: true }).fill('');
  await yRow.getByRole('link', { name: 'Открыть аккаунт' }).click();
  await page.getByRole('button', { name: 'Удалить аккаунт' }).click();
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(yRow).toHaveCount(0);
  await expect(rows.filter({ hasText: 'Основной Яндекс' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('account pages isolate Yandex login attempts and count only active nodes', async ({ page }) => {
  test.setTimeout(60000);
  const a = 'a'.repeat(32),
    b = 'b'.repeat(32),
    node = 'c'.repeat(32),
    deleted = 'e'.repeat(32),
    attempt = 'd'.repeat(32);
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'f'.repeat(64) } }),
  );
  const profiles = [
    {
      id: a,
      name: 'Личный',
      nodes: [node, deleted],
      linked_nodes: [
        { id: node, name: 'Дом', deleted: false },
        { id: deleted, name: 'Старый дом', deleted: true },
      ],
    },
    { id: b, name: 'Рабочий', nodes: [], linked_nodes: [] },
  ];
  await page.route(accountsUrl, (r) =>
    accountReply(
      r,
      profiles.map((p) => ({ ...p, provider: 'yandex' })),
    ),
  );
  await page.route('**/api/jobs', (r) => r.fulfill({ json: { jobs: [] } }));
  for (const profile of profiles) {
    await page.route('**/api/accounts/' + profile.id + '/yandex', (r) =>
      r.fulfill({ json: { ...profile, signed_in: false, expected_login: profile.name } }),
    );
  }
  const base = '**/api/accounts/' + b + '/yandex/login';
  await page.route('**/api/accounts/' + b + '/yandex/settings', (r) => r.fulfill({ json: { ok: true } }));
  await page.route(base, (r) => r.fulfill({ json: { attempt_id: attempt, state: 'starting' } }));
  await page.route(base + '/' + attempt, (r) =>
    r.fulfill({ json: { state: 'waiting', link: 'https://passport.yandex.ru/test' } }),
  );
  await page.goto('/accounts');
  const row = (id: string) => page.locator('[data-account-id="' + id + '"]');
  await expect(row(a).locator('td').nth(4)).toHaveText('1');
  await expect(row(a)).not.toContainText('Старый дом');
  await row(a).getByRole('link', { name: 'Открыть аккаунт' }).click();
  await expect(page).toHaveURL(new RegExp('/accounts/' + a + '$'));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Ноды, использующие аккаунт (1)' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Дом', exact: true })).toHaveAttribute('href', '/nodes/' + node);
  await expect(page.getByRole('link', { name: 'Старый дом' })).toHaveAttribute('href', '/nodes/' + deleted);
  await expect(page.getByRole('button', { name: 'Удалить аккаунт' })).toBeDisabled();
  await page.getByRole('group', { name: 'Удалить аккаунт' }).hover();
  await expect(page.getByRole('tooltip').getByText(/Чтобы удалить аккаунт, переключите/)).toBeVisible();
  await page.getByRole('link', { name: 'К списку аккаунтов' }).click();
  await row(b).getByRole('link', { name: 'Открыть аккаунт' }).click();
  await page.getByRole('button', { name: 'Войти в Яндекс', exact: true }).click();
  const confirmation = page.getByRole('link', { name: 'Открыть подтверждение в Яндексе' });
  await expect(confirmation).toBeVisible();
  await page.getByRole('link', { name: 'К списку аккаунтов' }).click();
  await row(a).getByRole('link', { name: 'Открыть аккаунт' }).click();
  await expect(page.getByLabel('Ожидаемый логин Яндекса')).toHaveValue('Личный');
  await expect(confirmation).toHaveCount(0);
  await page.getByRole('link', { name: 'К списку аккаунтов' }).click();
  await row(b).getByRole('link', { name: 'Открыть аккаунт' }).click();
  await expect(confirmation).toBeVisible();
});

test('account filters and sort survive reload and browser history', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/accounts');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const search = page.getByRole('textbox', { name: 'Найти аккаунт' });
  const request = page.waitForRequest(
    (r) => new URL(r.url()).pathname === '/api/accounts' && new URL(r.url()).searchParams.get('q') === 'Яндекс',
  );
  await search.fill('Яндекс');
  await request;
  const sort = page.waitForRequest(
    (r) => new URL(r.url()).pathname === '/api/accounts' && new URL(r.url()).searchParams.get('sort') === 'service',
  );
  await page.getByRole('columnheader', { name: 'Сервис' }).click();
  await sort;
  expect(new URL(page.url()).searchParams.get('sort')).toBe('service');
  await page.reload();
  await expect(search).toHaveValue('Яндекс');
  await page.goBack();
  await expect(page).toHaveURL(/sort=name/);
  await page.goForward();
  await expect(page).toHaveURL(/sort=service/);
});

test('disabled MAX logout and deletion explain node links on hover, keyboard focus and click', async ({ page }) => {
  const id = 'a'.repeat(32);
  const node = { id: 'b'.repeat(32), name: 'Дом', deleted: false };
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'f'.repeat(64) } }),
  );
  await page.route(accountsUrl, (r) =>
    accountReply(r, [
      { id, provider: 'max', name: 'Домашний', configured: true, nodes: [node.id], linked_nodes: [node] },
    ]),
  );
  await page.route('**/api/jobs', (r) => r.fulfill({ json: { jobs: [] } }));
  await page.goto('/accounts/' + id);
  const action = page.getByRole('group', { name: 'Выйти из MAX' });
  await expect(action.getByRole('button')).toBeDisabled();
  await action.hover();
  const hint = page.getByRole('tooltip').getByText(/Чтобы выйти, переключите/);
  await expect(hint).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(hint).toBeHidden();
  await page.getByRole('button', { name: 'Переименовать' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(action).toBeFocused();
  await expect(hint).toBeVisible();
  const remove = page.getByRole('group', { name: 'Удалить аккаунт' });
  await expect(remove.getByRole('button')).toBeDisabled();
  await page.getByRole('button', { name: 'Переименовать' }).focus();
  await page.keyboard.press('Tab');
  await expect(remove).toBeFocused();
  await expect(page.getByRole('tooltip').getByText(/Чтобы удалить аккаунт, переключите/)).toBeVisible();
  node.deleted = true;
  await page.reload();
  await action.click();
  await expect(page.getByRole('tooltip').getByText(/Удалённые ноды сохраняют привязку. Чтобы выйти/)).toBeVisible();
  await page.reload();
  await remove.click();
  await expect(page.getByRole('tooltip').getByText(/Чтобы удалить аккаунт, удалите их окончательно/)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Mail.ru login supports browser sign-in, cancellation and password with interactive confirmation', async ({
  page,
}) => {
  const starts: unknown[] = [];
  let cancelled = 0;
  let confirmed = false;
  await page.route('**/api/accounts/*/mailru/web/start', (route) => {
    starts.push(route.request().postDataJSON());
    return route.fulfill({ json: { attempt: 'a0f33664-bf2b-47bd-8fbd-14ea01126724', width: 760, height: 750 } });
  });
  await page.route('**/api/accounts/*/mailru/web/cancel', (route) => {
    cancelled++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/accounts/*/mailru/web/frame', (route) =>
    route.fulfill({
      json: confirmed
        ? { stage: 'done' }
        : {
            stage: 'waiting',
            image:
              'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9l5v0AAAAASUVORK5CYII=',
          },
    }),
  );
  await page.route('**/api/accounts/*/mailru/web/input', (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ action: { kind: 'text', value: '123456' } });
    confirmed = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/accounts');
  await page.getByLabel('Пароль панели').fill('ui-test-password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить аккаунт', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('.v-select').click();
  await page.getByRole('option', { name: 'Mail.ru', exact: true }).click();
  await dialog.getByLabel('Название аккаунта').fill('Автоматический вход');
  await dialog.getByRole('button', { name: 'Создать аккаунт' }).click();
  await page.getByRole('button', { name: 'Настроить Mail.ru' }).click();
  const enter = dialog.getByRole('button', { name: 'Войти в Mail.ru' });
  await expect(enter).toBeDisabled();
  await dialog.getByRole('button', { name: 'Открыть сайт Mail.ru' }).click();
  const viewer = dialog.getByAltText('Сайт Mail.ru в браузере сервера');
  await expect(viewer).toBeVisible();
  await dialog.getByRole('button', { name: 'Вернуться к входу' }).click();
  await expect.poll(() => cancelled).toBe(1);
  await dialog.getByLabel('Почта Mail.ru').fill('test@mail.ru');
  const password = dialog.getByLabel('Пароль Mail.ru');
  await expect(password).toHaveAttribute('type', 'password');
  await password.fill('fixture-secret');
  await enter.click();
  await expect(viewer).toBeVisible();
  await expect(password).toHaveCount(0);
  expect(starts).toEqual([{}, { credentials: { email: 'test@mail.ru', password: 'fixture-secret' } }]);
  await dialog.getByLabel('Текст для выбранного поля').fill('123456');
  await dialog.getByRole('button', { name: 'Ввести', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(confirmed).toBe(true);
});
