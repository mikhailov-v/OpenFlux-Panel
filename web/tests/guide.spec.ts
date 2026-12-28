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
    expect(await picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(width < 600 ? 780 : 1280);

    // A link to another guide page stays in the panel and opens the heading it names.
    await page.getByRole('link', { name: 'Аккаунты', exact: true }).last().click();
    await expect(page).toHaveURL(/\/guide\/accounts$/);
    await expect(page.getByRole('heading', { name: 'Аккаунты', level: 1 })).toBeVisible();
    await page.getByRole('link', { name: 'Создание ноды' }).last().click();
    await expect(page.getByRole('heading', { name: 'Создание ноды', level: 1 })).toBeVisible();
    await page.getByRole('link', { name: 'подготовку L3' }).click();
    await expect(page).toHaveURL(/\/guide\/first-run#/);
    await expect(page.getByRole('heading', { name: 'Шаг 2. Подготовьте L3' })).toBeInViewport();

    // Other documentation opens on GitHub in a new tab.
    await expect(page.getByRole('link', { name: 'справочнике' })).toHaveAttribute(
      'href',
      'https://github.com/mikhailov-v/OpenFlux-Panel/blob/main/docs/first-run.md#2-режим-l3',
    );
    await expect(page.getByRole('link', { name: 'справочнике' })).toHaveAttribute('target', '_blank');

    // Contents, neighbours and a missing page.
    await page.getByRole('link', { name: 'Оглавление справки' }).click();
    await expect(page.getByRole('heading', { name: 'Как пользоваться панелью OpenFlux' })).toBeVisible();
    await page.goto('/guide/start');
    await page.getByRole('link', { name: 'Первый запуск' }).last().click();
    await expect(page).toHaveURL(/\/guide\/first-run$/);
    await page.goto('/guide/missing');
    await expect(page.getByRole('heading', { name: 'Страница справки не найдена' })).toBeVisible();
    expect(errors).toEqual([]);
  });
