import { jobReply, jobsUrl } from './panel-list-fixture';
import { mockAccounts } from './accounts-fixture';
import { nodeListUrl, nodeListReply } from './node-list-fixture';
import { test, expect, type Page } from '@playwright/test';
import { mockDevice } from './device-fixture';
const id = 'a'.repeat(32);
async function fixture(page: Page, count = 3) {
  await mockDevice(page);
  await mockAccounts(page);
  await page.route('**/api/nodes/deleted', (r) => nodeListReply(r, []));
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route(nodeListUrl, (r) =>
    nodeListReply(
      r,
      Array.from({ length: count }, (_, i) => ({
        id: i === 0 ? id : i.toString(16).padStart(32, '0'),
        name: i === 0 ? 'Дом — ' + 'ОченьДлинноеИмя'.repeat(8) : `Нода ${i + 1}`,
        transport: 'telemost',
        lifecycle: 'ready',
        service: i === 0 ? 'active' : 'inactive',
      })),
    ),
  );
  await page.route(jobsUrl, (r) => jobReply(r, []));
  await page.route('**/api/yandex', (r) =>
    r.fulfill({ json: { signed_in: true, busy: false, user: { login: 'test' }, nodes: [id] } }),
  );
  await page.route('**/api/watchdog', (r) =>
    r.fulfill({ json: { enabled: true, nodes: { [id]: { status: 'healthy', restarts: 0 } } } }),
  );
}
async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}
for (const colorScheme of ['light', 'dark'] as const)
  for (const width of [360, 1280])
    test(`page appearance and larger text ${colorScheme} ${width}`, async ({ page }) => {
      test.setTimeout(60000);
      await page.setViewportSize({ width, height: 850 });
      await page.emulateMedia({ colorScheme });
      await fixture(page);
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      for (const [path, name] of [
        ['', 'Показатели устройства'],
        ['nodes', 'Ноды'],
        ['nodes/' + id, 'Дом'],
        ['accounts', 'Аккаунты'],
        ['device', 'Движок OpenFlux'],
        ['actions', 'Задания'],
      ] as const) {
        await page.goto('/' + path);
        await expect(page.getByRole('heading', { name: new RegExp(name) }).first()).toBeVisible();
        await expect(page.locator('.v-application')).toHaveClass(/v-theme--dark/);
        await noOverflow(page);
        await page.screenshot({
          path: `test-results/appearance-${path.replaceAll('/', '-') || 'overview'}-${colorScheme}-${width}.png`,
          fullPage: true,
        });
        await page.evaluate(() => (document.documentElement.style.fontSize = '32px'));
        await noOverflow(page);
      }
      await page.goto('/nodes/' + id);
      const restart = page.getByRole('button', { name: 'Перезапустить', exact: true });
      await restart.focus();
      await expect(restart).toBeVisible();
      await restart.click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(page.locator('.v-overlay__content[class*="-enter-active"]')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await restart.focus();
      expect(await restart.evaluate((e) => getComputedStyle(e).outlineStyle)).toBe('solid');
      expect(errors).toEqual([]);
    });
test('the menu header lines up with the page header on a desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await fixture(page);
  await page.goto('/nodes');
  await expect(page.getByRole('heading', { name: 'Ноды', level: 1 })).toBeVisible();
  const bottom = (selector: string) =>
    page.locator(selector).evaluate((element) => element.getBoundingClientRect().bottom);
  expect(await bottom('.panel-brand')).toBe(await bottom('.v-app-bar'));
});
for (const width of [1920, 2560])
  test(`the content starts next to the menu on a wide screen ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await fixture(page);
    await page.goto('/nodes');
    await expect(page.locator('[data-node-id]').first()).toBeVisible();
    const box = (selector: string) => page.locator(selector).evaluate((element) => element.getBoundingClientRect());
    const menu = await box('.v-navigation-drawer');
    const content = await box('.panel-page');
    expect(content.left).toBe(menu.right);
    expect(content.width).toBe(1680);
  });
test('theme stays dark with light OS and previous saved choice', async ({ page }) => {
  await fixture(page);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.addInitScript(() => localStorage.setItem('openflux-theme', 'light'));
  await page.goto('/nodes');
  await expect(page.locator('.v-application')).toHaveClass(/v-theme--dark/);
  await expect(page.getByRole('combobox', { name: 'Тема оформления' })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.v-application')).toHaveClass(/v-theme--dark/);
});
test('100 nodes, search beyond first page, empty and failed lists', async ({ page }) => {
  await fixture(page, 100);
  await page.goto('/nodes?status=all');
  await expect(page.locator('[data-node-id]')).toHaveCount(25);
  await page.getByRole('button', { name: 'Следующая страница' }).click();
  await expect(page.getByText('Нода 26', { exact: true })).toBeInViewport();
  await page.getByRole('textbox', { name: 'Найти ноду', exact: true }).fill('Нода 100');
  await expect(page.locator('[data-node-id]')).toHaveCount(1);
  await expect(page.getByText('Нода 100', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Найти ноду', exact: true }).fill('нет совпадений');
  await expect(page.getByText('По этим фильтрам нод нет.')).toBeVisible();
  await page.getByRole('button', { name: 'Сбросить фильтры' }).click();
  await expect(page.locator('[data-node-id]')).toHaveCount(25);
  await page.route(nodeListUrl, (r) => nodeListReply(r, []));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Нод пока нет', exact: true })).toBeVisible();
  await page.route(nodeListUrl, (r) => r.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await page.reload();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText('Здесь появятся ваши ноды.', { exact: false })).toHaveCount(0);
});
