import { test, expect } from '@playwright/test';
import { mockDevice, readyMetrics } from './device-fixture';
import { jobReply, jobsUrl } from './panel-list-fixture';
test.beforeEach(async ({ page }) => {
  await mockDevice(page);
  for (const [path, json] of Object.entries({
    session: { logged_in: true, password_set: true, csrf: 'a'.repeat(64) },
    nodes: { nodes: [] },
    yandex: { signed_in: false, busy: false },
    watchdog: { enabled: true, nodes: {} },
  }))
    await page.route('**/api/' + path, (r) => r.fulfill({ json }));
  await page.route(jobsUrl, (r) => jobReply(r, []));
});
test('device metrics show missing sensors, unavailable accounting and stale/error states', async ({ page }) => {
  await page.route('**/api/metrics', (r) =>
    r.fulfill({
      json: {
        ...readyMetrics,
        measured_at: '2026-01-01T00:00:00Z',
        cpu_percent: null,
        services: [{ node_id: null, memory_bytes: null, cpu_percent: null }],
      },
    }),
  );
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Показатели устройства', exact: true })).toBeVisible();
  await expect(page.getByText('Данные устарели', { exact: false })).toBeVisible();
  await expect(page.getByText('Не используется', { exact: true })).toBeVisible();
  await expect(page.getByText('Память: Нет данных', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.route('**/api/metrics', (r) => r.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await page.getByRole('button', { name: 'Обновить показатели' }).click();
  await expect(page.getByText('Нет ответа устройства.', { exact: false })).toBeVisible();
  await expect(page.locator('.service-metric').getByText('OpenFlux Panel', { exact: true })).toBeVisible();
});
test('metrics poll only on visible overview and stop on logout', async ({ page }) => {
  test.setTimeout(45000);
  let calls = 0,
    signed = true;
  await page.route('**/api/session', (r) =>
    r.fulfill({ json: { logged_in: signed, password_set: true, csrf: 'a'.repeat(64) } }),
  );
  await page.route('**/api/logout', (r) => {
    signed = false;
    return r.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/metrics', (r) => {
    calls++;
    return r.fulfill({ json: { ...readyMetrics, measured_at: new Date().toISOString() } });
  });
  await page.goto('/');
  await expect.poll(() => calls).toBe(1);
  await expect.poll(() => calls, { timeout: 12000 }).toBe(2);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const before = calls;
  await page.waitForTimeout(10500);
  expect(calls).toBe(before);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => calls).toBe(before + 1);
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Вход в панель' })).toBeVisible();
  const last = calls;
  await page.waitForTimeout(10500);
  expect(calls).toBe(last);
});

test('small swap usage is displayed in MiB instead of rounding to zero GiB', async ({ page }) => {
  await page.route('**/api/metrics', (r) =>
    r.fulfill({
      json: { ...readyMetrics, swap: { total: 512 * 1024 ** 2, used: 50 * 1024 ** 2, available: 462 * 1024 ** 2 } },
    }),
  );
  await page.goto('/');
  await expect(page.getByText('50 МиБ', { exact: true })).toBeVisible();
});
