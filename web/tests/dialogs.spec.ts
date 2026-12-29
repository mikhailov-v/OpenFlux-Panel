import { mockAccounts } from './accounts-fixture';
import { nodeListUrl, nodeListReply } from './node-list-fixture';
import { test, expect, type Page } from '@playwright/test';
import { mockDevice } from './device-fixture';

async function expectOpaqueDialog(page: Page) {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  // Opening/closing transitions can overlap when cycling dialogs quickly.
  // Wait for the UI to settle before inspecting it or sending Escape.
  await expect(
    page.locator('.v-overlay__content[class*="-enter-active"], .v-overlay__content[class*="-leave-active"]'),
  ).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length))
    .toBe(0);
  const card = dialog.locator('.v-card').first();
  // Inspect rendered pixels' base color, not a variant/class name: outlined
  // cards used to inherit a fully transparent background in every dialog.
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const { backgroundColor, opacity } = getComputedStyle(element);
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        context.fillStyle = backgroundColor;
        context.fillRect(0, 0, 1, 1);
        return context.getImageData(0, 0, 1, 1).data[3] === 255 && opacity === '1';
      }),
    )
    .toBe(true);
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
      }),
    )
    .toBe(true);
}

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [360, 1280]) {
    test(`opaque dialogs, menus and close controls: ${colorScheme}, ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ colorScheme });
      await mockDevice(page);
      await mockAccounts(page);
      const id = 'c'.repeat(32),
        errors: string[] = [],
        writes: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('request', (request) => {
        if (request.method() !== 'GET') writes.push(new URL(request.url()).pathname);
      });
      await page.route('**/api/session', (r) =>
        r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
      );
      await page.route('**/api/jobs', (r) => r.fulfill({ json: { jobs: [] } }));
      await page.route('**/api/watchdog', (r) => r.fulfill({ json: { enabled: true, nodes: {} } }));
      await page.route('**/api/yandex', (r) =>
        r.fulfill({ json: { signed_in: true, busy: false, user: { login: 'test-account' }, nodes: [id] } }),
      );
      await page.route(nodeListUrl, (r) =>
        nodeListReply(r, [
          {
            id,
            name: 'Проверочная нода',
            transport: 'telemost',
            lifecycle: 'ready',
            service: 'inactive',
          },
        ]),
      );
      await page.route('**/api/nodes/' + id, (r) =>
        r.fulfill({ json: { settings: { url: 'https://telemost.yandex.ru/j/12345678901234', mode: 'l3' } } }),
      );
      await page.route('**/api/nodes/' + id + '/share', (r) =>
        r.fulfill({ json: { link: 'openflux://v1/test-only', qr: 'data:image/svg+xml;base64,PHN2Zy8+' } }),
      );
      await page.goto('/nodes?status=all');
      await expect(page.getByText('Проверочная нода', { exact: true })).toBeVisible();

      for (const name of ['Добавить ноду', 'Настройки', 'Копировать', 'Переименовать', 'Удалить', 'QR-профиль']) {
        if (name === 'Настройки') await page.getByRole('link', { name: 'Просмотреть ноду', exact: true }).click();
        await page.getByRole('button', { name, exact: true }).click();
        await expectOpaqueDialog(page);
        if (name === 'Добавить ноду') {
          await page
            .locator('.v-select')
            .filter({ has: page.getByRole('combobox', { name: 'Транспорт', exact: true }) })
            .click();
          await page.getByRole('option', { name: 'MAX', exact: true }).click();
          await expect(page.getByLabel('Серверный аккаунт MAX', { exact: true })).toBeVisible();
          await expectOpaqueDialog(page);
          const cancel = page.getByRole('dialog').getByRole('button', { name: 'Отмена', exact: true });
          await cancel.scrollIntoViewIfNeeded();
          await page.screenshot({ path: `test-results/dialog-${colorScheme}-${width}.png` });
          await cancel.click();
        } else if (name === 'Переименовать') {
          await page.getByLabel('Новое имя').fill('Другое имя без сохранения');
          await page.keyboard.press('Escape');
        } else {
          await page
            .getByRole('dialog')
            .getByRole('button', { name: name === 'QR-профиль' ? 'Закрыть' : 'Отмена', exact: true })
            .click();
        }
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
      await page.goto('/accounts');
      await page.getByRole('link', { name: 'Открыть аккаунт', exact: true }).click();
      await page.getByRole('button', { name: 'Выйти из Яндекса', exact: true }).click();
      await expectOpaqueDialog(page);
      await page.getByRole('dialog').getByRole('button', { name: 'Отмена', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(writes).toEqual(['/api/nodes/' + id + '/share']);
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  }
}
