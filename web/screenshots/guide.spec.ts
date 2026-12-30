/**
 * Screenshots of the user guide (`npm run guide` → docs/guide/images/{desktop,mobile}/NAME.png).
 * Each shot is taken on a computer screen and on a phone screen. The guide text refers to a shot by
 * its name (`<!-- screenshot: NAME | caption -->`); tools/guide.mjs then writes the image tags.
 *
 * The panel is a demo with mocked answers (demo-panel.ts). A shot marks the control the text tells
 * the reader to press with a red frame (`mark`).
 */
import { writeFileSync } from 'node:fs';
import { test, expect, type Locator, type Page } from '@playwright/test';
import {
  NOW,
  deletedNode,
  freshPanel,
  mainNode,
  mockPanel,
  workingPanel,
  yandexAccount,
  demoAccounts,
  type DemoState,
} from './demo-panel';

type Device = 'desktop' | 'mobile';
const devices: Record<Device, { width: number; height: number; scale: number }> = {
  desktop: { width: 1280, height: 800, scale: 1 },
  mobile: { width: 390, height: 844, scale: 2 },
};

interface Shot {
  /** File name without extension, and the name the guide text uses. */
  name: string;
  /** Demo panel state; the working panel with six nodes by default. */
  state?: () => DemoState;
  /** The sign-in form instead of the panel. */
  signedOut?: boolean;
  url: string;
  /** What must be on screen before anything else happens. */
  ready: (page: Page) => Locator;
  /** Clicks and typing that bring the screen to the state shown. */
  act?: (page: Page, device: Device) => Promise<void>;
  /** The control the text tells the reader to use. */
  mark?: (page: Page, device: Device) => Locator;
  /** Scroll this into view before the shot. */
  scroll?: (page: Page, device: Device) => Locator;
  /** Only this element instead of the whole screen. */
  clip?: (page: Page) => Locator;
  /** One device only, for screens that exist only on a computer or only on a phone. */
  only?: Device;
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const dialog = (page: Page) => page.locator('.v-overlay--active .v-card').last();
async function openMenu(page: Page, device: Device) {
  if (device === 'mobile') await page.getByRole('button', { name: 'Открыть меню' }).click();
}
async function choose(page: Page, label: string, option: string) {
  await page
    .locator('.v-select')
    .filter({ has: page.getByRole('combobox', { name: label }) })
    .click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

const shots: Shot[] = [
  // Вход и устройство панели
  {
    name: 'login',
    signedOut: true,
    url: '/',
    ready: (page) => page.getByLabel('Пароль панели'),
    act: async (page) => page.getByLabel('Пароль панели').fill('пароль-панели'),
    mark: (page) => button(page, 'Войти'),
  },
  {
    name: 'menu',
    url: '/nodes',
    ready: (page) => page.getByRole('cell', { name: mainNode.name }).first(),
    act: openMenu,
    mark: (page) => page.getByRole('navigation').locator('.panel-navigation'),
  },
  // Первый запуск
  {
    name: 'nodes-empty',
    state: freshPanel,
    url: '/nodes',
    ready: (page) => page.getByRole('heading', { name: 'Нод пока нет' }),
    mark: (page) => page.getByRole('link', { name: '«Устройство»' }),
  },
  {
    name: 'engine-install',
    state: freshPanel,
    url: '/device',
    ready: (page) => button(page, 'Установить OpenFlux v0.18.0'),
    scroll: (page) => page.getByRole('heading', { name: 'Движок OpenFlux', exact: true }),
    mark: (page) => button(page, 'Установить OpenFlux v0.18.0'),
  },
  {
    name: 'l3-prepare',
    state: () => ({ ...freshPanel(), engine: true }),
    url: '/device',
    ready: (page) => button(page, 'Подготовить L3'),
    scroll: (page) => page.getByRole('heading', { name: 'Режим L3' }),
    mark: (page) => button(page, 'Подготовить L3'),
  },
  // Аккаунты
  {
    name: 'accounts',
    url: '/accounts',
    ready: (page) => page.getByRole('cell', { name: 'Мой Яндекс' }),
    mark: (page) => button(page, 'Добавить аккаунт'),
  },
  {
    name: 'account-add',
    url: '/accounts',
    ready: (page) => page.getByRole('cell', { name: 'Мой Яндекс' }),
    act: async (page) => {
      await button(page, 'Добавить аккаунт').click();
      await page.getByLabel('Название аккаунта').fill('Мой Яндекс');
    },
    mark: (page) => button(page, 'Создать аккаунт'),
  },
  {
    name: 'yandex-login',
    url: '/accounts/' + yandexAccount.id,
    ready: (page) => button(page, 'Войти в Яндекс'),
    act: async (page) => {
      await button(page, 'Войти в Яндекс').click();
      await expect(page.getByAltText('QR входа в Яндекс')).toBeVisible();
    },
    scroll: (page, device) =>
      device === 'mobile'
        ? page.getByRole('link', { name: 'Открыть подтверждение в Яндексе' })
        : page.getByRole('heading', { name: 'Вход в Яндекс' }),
    mark: (page) => page.getByRole('link', { name: 'Открыть подтверждение в Яндексе' }),
  },
  {
    name: 'mailru-login',
    url: '/accounts/' + demoAccounts[1]!.id,
    ready: (page) => button(page, 'Настроить Mail.ru'),
    act: async (page) => {
      await button(page, 'Настроить Mail.ru').click();
      await expect(page.getByLabel('Пароль Mail.ru')).toBeVisible();
    },
    mark: (page) => dialog(page).getByLabel('Почта Mail.ru'),
  },
  {
    name: 'mailru-cookies',
    url: '/accounts/' + demoAccounts[1]!.id,
    ready: (page) => button(page, 'Настроить Mail.ru'),
    act: async (page) => {
      await button(page, 'Настроить Mail.ru').click();
      await button(page, 'Загрузить cookies вручную').click();
      await expect(page.getByLabel('Значение Mpop')).toBeVisible();
    },
    mark: (page) => dialog(page).getByLabel('Значение Mpop'),
  },
  {
    name: 'cups-login',
    url: '/accounts/' + demoAccounts[2]!.id,
    ready: (page) => button(page, 'Настроить Cups.online'),
    act: async (page) => {
      await button(page, 'Настроить Cups.online').click();
      await page.getByLabel('Email All Cups').fill('me@example.com');
      await page.getByLabel('Пароль All Cups').fill('пароль');
    },
    mark: (page) => button(page, 'Сохранить'),
  },
  {
    name: 'max-phone',
    url: '/accounts',
    ready: (page) => page.getByRole('cell', { name: 'Мой Яндекс' }),
    act: async (page) => {
      await button(page, 'Добавить аккаунт').click();
      await choose(page, 'Сервис', 'MAX');
      await page.getByLabel('Номер телефона').fill('+79990000001');
    },
    mark: (page) => button(page, 'Получить код'),
  },
  // Создание ноды
  {
    name: 'node-add',
    url: '/nodes',
    ready: (page) => page.getByRole('cell', { name: mainNode.name }).first(),
    mark: (page) => button(page, 'Добавить ноду'),
  },
  {
    name: 'node-create',
    url: '/nodes',
    ready: (page) => button(page, 'Добавить ноду'),
    act: async (page) => {
      await button(page, 'Добавить ноду').click();
      await page.getByLabel('Имя ноды').fill('Телефон — встреча');
      await expect(page.getByRole('checkbox', { name: 'Создать ресурс автоматически' })).toBeChecked();
    },
    mark: (page) => button(page, 'Создать ноду'),
  },
  // Подключение телефона
  {
    name: 'node-qr',
    url: '/nodes/' + mainNode.id,
    ready: (page) => button(page, 'QR-профиль'),
    act: async (page) => {
      await button(page, 'QR-профиль').click();
      await expect(page.getByAltText('QR-профиль OpenFlux')).toBeVisible();
      // The node's controls are off while the profile is read; behind the dialog they come back.
      await expect(page.getByRole('switch', { name: 'Включена' })).toBeEnabled();
    },
    mark: (page) => page.getByRole('button', { name: 'Скопировать ссылку OpenFlux' }),
  },
  // Список нод
  {
    name: 'nodes',
    url: '/nodes',
    ready: (page) => page.getByRole('cell', { name: mainNode.name }).first(),
  },
  {
    name: 'nodes-filters',
    url: '/nodes',
    ready: (page) => page.getByRole('cell', { name: mainNode.name }).first(),
    act: async (page) => button(page, 'Ещё фильтры').click(),
    clip: (page) => page.getByLabel('Фильтры нод'),
  },
  // Страница ноды
  {
    name: 'node',
    url: '/nodes/' + mainNode.id,
    ready: (page) => page.getByRole('heading', { name: mainNode.name }),
  },
  {
    name: 'node-settings',
    url: '/nodes/' + mainNode.id,
    ready: (page) => button(page, 'Настройки'),
    act: async (page) => {
      await button(page, 'Настройки').click();
      await expect(page.getByLabel('Ссылка на встречу, доску или документ')).toHaveValue(/telemost/);
    },
  },
  {
    name: 'node-journal',
    url: '/nodes/' + mainNode.id,
    ready: (page) => button(page, 'Журнал'),
    act: async (page) => {
      await button(page, 'Журнал').click();
      await expect(page.getByText('Создание ноды').first()).toBeVisible();
    },
    scroll: (page) => button(page, 'Журнал'),
  },
  {
    name: 'node-service-log',
    url: '/nodes/' + mainNode.id,
    ready: (page) => button(page, 'Журнал службы'),
    act: async (page) => {
      await button(page, 'Журнал службы').click();
      await expect(page.getByText('Клиент подключился')).toBeVisible();
    },
    scroll: (page) => button(page, 'Журнал службы'),
  },
  {
    name: 'node-deleted',
    url: '/nodes/' + deletedNode.id,
    ready: (page) => page.getByRole('heading', { name: deletedNode.name }),
    mark: (page) => button(page, 'Восстановить'),
  },
  // Обзор
  {
    name: 'overview',
    url: '/',
    ready: (page) => page.getByRole('heading', { name: 'Требует внимания' }),
  },
  // Устройство
  {
    name: 'device',
    url: '/device',
    ready: (page) => page.getByRole('heading', { name: 'Движок OpenFlux', exact: true }),
  },
  {
    name: 'watchdog',
    url: '/device',
    ready: (page) => page.getByRole('heading', { name: 'Автоматическая проверка туннелей' }),
    clip: (page) =>
      page.locator('.v-card').filter({ has: page.getByRole('heading', { name: 'Автоматическая проверка туннелей' }) }),
  },
  // Задания
  {
    name: 'actions',
    url: '/actions',
    ready: (page) => page.getByText('Установка OpenFlux').first(),
  },
  // Настройки
  {
    name: 'settings-password',
    url: '/settings',
    ready: (page) => page.getByRole('heading', { name: 'Пароль панели' }),
    clip: (page) => page.locator('section[aria-labelledby="password-settings-title"]'),
  },
  {
    name: 'settings-backup',
    url: '/settings',
    ready: (page) => page.getByRole('heading', { name: 'Резервная копия' }),
    clip: (page) => page.locator('section[aria-labelledby="backup-title"]'),
  },
  {
    name: 'settings-about',
    url: '/settings',
    ready: (page) => page.getByTestId('panel-version'),
    clip: (page) => page.locator('section[aria-labelledby="about-title"]'),
  },
];

const MARK = 'guide-mark';
for (const shot of shots)
  for (const device of Object.keys(devices) as Device[]) {
    if (shot.only && shot.only !== device) continue;
    test(`${shot.name} ${device}`, async ({ browser }) => {
      const size = devices[device];
      const context = await browser.newContext({
        viewport: { width: size.width, height: size.height },
        deviceScaleFactor: size.scale,
        isMobile: device === 'mobile',
        hasTouch: device === 'mobile',
        locale: 'ru-RU',
        timezoneId: 'Europe/Moscow',
        colorScheme: 'dark',
        reducedMotion: 'reduce',
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.clock.setFixedTime(NOW);
      const unanswered = await mockPanel(page, (shot.state ?? workingPanel)());
      if (shot.signedOut)
        await page.route('**/api/session', (r) => r.fulfill({ json: { logged_in: false, password_set: true } }));
      await page.goto(shot.url);
      await expect(shot.ready(page)).toBeVisible();
      await shot.act?.(page, device);
      await page.addStyleTag({
        content: `.${MARK} { outline: 3px solid #ff4d5e !important; outline-offset: 3px; border-radius: 6px; }`,
      });
      const mark = shot.mark?.(page, device);
      if (mark) await mark.evaluate((el, name) => el.classList.add(name), MARK);
      const scroll = shot.scroll?.(page, device);
      if (scroll) await scroll.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      // Fixed headers cover what was scrolled to the top: leave room for them.
      if (scroll) await page.evaluate(() => window.scrollBy(0, -80));
      // The pointer left over a button after a click would show its hover state.
      if (device === 'desktop') await page.mouse.move(0, 0);
      // A focused field has a frame of its own; only the mark should stand out.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      // Progress bars of finished reads and closing menus fade out.
      await page.waitForTimeout(500);
      // A transition still running would make the picture differ from run to run: wait until two
      // screenshots in a row are the same, so that an unchanged screen keeps the same file.
      const options = { animations: 'disabled', caret: 'hide' } as const;
      const take = () => (shot.clip ? shot.clip(page).screenshot(options) : page.screenshot(options));
      let picture = await take();
      for (let attempt = 0; attempt < 10; attempt++) {
        await page.waitForTimeout(200);
        const again = await take();
        if (again.equals(picture)) break;
        picture = again;
      }
      writeFileSync(`docs/guide/images/${device}/${shot.name}.png`, picture);
      expect(errors).toEqual([]);
      expect(unanswered, 'requests the demo panel does not answer').toEqual([]);
      await context.close();
    });
  }
