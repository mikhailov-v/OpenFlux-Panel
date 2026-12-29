import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';

/** Simulate MAX itself while keeping the panel's account storage and browser flow real. */
export async function mockMaxLogin(page: Page, viewerForPhone: (phone: string) => string) {
  await page.route('**/api/accounts/*/max/login/start', (route) => {
    const body = route.request().postDataJSON() as { phone: string };
    expect(body.phone).toMatch(/^\+7\d{10}$/);
    return route.fulfill({
      json: { stage: 'code', attempt: 'a0f33664-bf2b-47bd-8fbd-14ea01126724', phone: body.phone },
    });
  });
  await page.route('**/api/accounts/*/max/login/confirm', async (route) => {
    const request = route.request();
    const body = request.postDataJSON() as { code: string };
    expect(body.code).toBe('123456');
    const phone = (await page.getByRole('dialog').getByLabel('Номер телефона').inputValue()).replace(/[\s()-]/g, '');
    const url = request.url().replace('/max/login/confirm', '/max');
    const stored = await route.fetch({
      url,
      method: 'PUT',
      postData: JSON.stringify({ token: 'T'.repeat(150), viewer_id: viewerForPhone(phone) }),
    });
    expect(stored.status()).toBe(200);
    return route.fulfill({ json: { ok: true } });
  });
}
