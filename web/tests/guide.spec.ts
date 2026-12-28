import { test, expect } from '@playwright/test';
import { mockDevice, readyEngine } from './device-fixture';
import { nodeListReply, nodeListUrl } from './node-list-fixture';
import { jobReply, jobsUrl } from './panel-list-fixture';

test.beforeEach(async ({ page }) => {
  await mockDevice(page);
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) => nodeListReply(r, []));
  await page.route(jobsUrl, (r) => jobReply(r, []));
});

for (const width of [360, 1280])
  test(`guide: contents, pages, pictures for the screen and links ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // An empty node list without an engine leads to the guide.
    await page.route('**/api/engines', (r) => r.fulfill({ json: { ...readyEngine, installed: [] } }));
    await page.goto('/nodes');
    await page.getByRole('link', { name: 'справке' }).click();
    await expect(page).toHaveURL(/\/guide\/first-run$/);
    await expect(page.getByRole('heading', { name: 'Первый запуск', level: 1 })).toBeVisible();
    await expect(page).toHaveTitle('Первый запуск — OpenFlux Panel');
    await expect(page.locator('.panel-brand-name')).toHaveText('OpenFlux Panel');
    await expect(page.locator('.v-list-item--active')).toHaveText('Справка');

    // The phone picture (taken at double density) on a phone, the computer one otherwise.
    const picture = page.getByRole('img', { name: 'Установка движка' });
    await picture.scrollIntoViewIfNeeded();
    await expect
      .poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(width < 600 ? 780 : 1280);

    // A link to another guide page stays in the panel and opens the heading it names.
    await page.getByRole('link', { name: 'Аккаунты', exact: true }).last().click();
    await expect(page).toHaveURL(/\/guide\/accounts$/);
    await expect(page.getByRole('heading', { name: 'Аккаунты', level: 1 })).toBeVisible();
    await page.getByRole('link', { name: 'Создание ноды' }).last().click();
    await expect(page.getByRole('heading', { name: 'Создание ноды', level: 1 })).toBeVisible();
    await page.getByRole('link', { name: 'подготовку L3' }).click();
    await expect(page).toHaveURL(/\/guide\/first-run#/);
    await expect(page.getByRole('heading', { name: 'Шаг 2. Подготовьте L3' })).toBeInViewport();

    // The reference is part of the panel too, and its links lead back to the guide.
    await page.getByRole('link', { name: 'справочнике' }).click();
    await expect(page).toHaveURL(/\/guide\/reference\/first-run#/);
    await expect(page.getByRole('heading', { name: '2. Режим L3' })).toBeInViewport();
    await expect(page.locator('.v-list-item--active')).toHaveText('Справка');
    await page.getByRole('link', { name: 'описании нод' }).click();
    await expect(page.getByRole('heading', { name: 'Ноды: подробно', level: 1 })).toBeVisible();
    const phoneList = page.getByRole('img', { name: 'Список нод на телефоне' });
    await phoneList.scrollIntoViewIfNeeded();
    await expect.poll(() => phoneList.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(780);
    await page.goto('/guide/reference/install');
    await expect(page.locator('.guide-content pre').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('.guide-content').getByRole('link', { name: 'первый запуск' }).click();
    await expect(page).toHaveURL(/\/guide\/first-run$/);

    // Contents, neighbours and a missing page.
    await page.getByRole('link', { name: 'Оглавление справки' }).click();
    await expect(page.getByRole('heading', { name: 'Как пользоваться панелью OpenFlux' })).toBeVisible();
    await page.goto('/guide/start');
    await page.getByRole('link', { name: 'Первый запуск' }).last().click();
    await expect(page).toHaveURL(/\/guide\/first-run$/);
    for (const missing of ['/guide/missing', '/guide/reference/missing', '/guide/reference/development']) {
      await page.goto(missing);
      await expect(page.getByRole('heading', { name: 'Страница справки не найдена' })).toBeVisible();
    }
    expect(errors).toEqual([]);
  });

test('every page of the guide shows its pictures and does not lead to the documentation on GitHub', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/guide');
  const contents = page.locator('.guide-content a[href^="/guide/"]');
  await expect(contents.first()).toBeVisible();
  const pages = await contents.evaluateAll((links) => [...new Set(links.map((a) => a.getAttribute('href')!))]);
  expect(pages.filter((path) => path.startsWith('/guide/reference/'))).toHaveLength(5);
  for (const path of ['/guide', ...pages]) {
    await page.goto(path);
    await expect(page.locator('.guide-content h1')).toBeVisible();
    await expect(page.locator('.guide-content a[href*="OpenFlux-Panel/blob/"]'), path).toHaveCount(0);
    const broken = () =>
      page
        .locator('.guide-content img')
        .evaluateAll((all) => (all as HTMLImageElement[]).filter((img) => !img.naturalWidth).map((img) => img.alt));
    await expect.poll(broken, path).toEqual([]);
  }
});
