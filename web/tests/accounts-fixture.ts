import { accountsUrl, accountReply } from './panel-list-fixture';
import type { Page } from '@playwright/test';

export async function mockAccounts(page: Page) {
  await page.route(accountsUrl, (route) =>
    accountReply(route, [
      {
        id: 'yandex',
        provider: 'yandex',
        name: 'Основной Яндекс',
        signed_in: true,
        user: { login: 'test', name: 'test', uid: '1' },
        nodes: [],
        linked_nodes: [],
      },
    ]),
  );
}
