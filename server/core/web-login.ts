import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { MaxProfile } from './account-profiles.js';
import {
  cloudCookies,
  cloudHome,
  fillMailru,
  mailruLoginUrl,
  verifiedMailruExport,
  type MailruCredentials,
} from './mailru-web.js';
import { Cdp } from './cdp.js';
import { ApiError } from './errors.js';
import { maxPhone } from './max-login.js';
import { log, errorKind } from './log.js';

/** The page size; installer/max-browser starts its screen and window with the same. */
export const width = 760;
export const height = 750;
const lifetimeMs = 10 * 60 * 1000;

export type WebProvider = 'max' | 'mailru';
type SignIn = { provider: 'max'; phone: string } | { provider: 'mailru'; credentials?: MailruCredentials };
type Session = {
  provider: WebProvider;
  service: string;
  signedInAt?: number;
  mailPage?: 'inbox' | 'cloud' | 'other';
  openedCloud?: boolean;
  verifyAfter?: number;
  checks?: number;
  verifying?: boolean;
  owner: string;
  account: string;
  attempt: string;
  cdp?: Cdp;
  /** The CDP session of the sign-in page. */
  page?: string;
  mouse: { x: number; y: number };
  timer: NodeJS.Timeout;
  ready: boolean;
  failed: boolean;
  closed: boolean;
  frameFailures: number;
};

export type WebAction = {
  kind: 'click' | 'drag' | 'scroll' | 'key' | 'text';
  x?: number;
  y?: number;
  to_x?: number;
  to_y?: number;
  delta_y?: number;
  value?: string;
};

function webProfile(raw: unknown): MaxProfile | null {
  if (typeof raw !== 'string' || !raw) return null;
  let token: unknown;
  try {
    token = (JSON.parse(raw) as { token?: unknown }).token;
  } catch {
    return null;
  }
  const viewer_id = raw.match(/"viewerId"\s*:\s*"?([1-9]\d{0,18})"?/)?.[1];
  if (
    typeof token !== 'string' ||
    !/^[A-Za-z0-9_-]{100,4000}$/.test(token) ||
    !viewer_id ||
    BigInt(viewer_id) > 9223372036854775807n
  )
    return null;
  return { token, viewer_id };
}

/** Keys the panel may press, as CDP describes them. */
const keys: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
};

/** The centre of the phone sign-in button, or null while the page has none. */
const phoneButton = `(() => {
  const label = /Sign in with phone number|Войти по номеру телефона|Вход по номеру телефона/i;
  const walker = document.createTreeWalker(document.body ?? document, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!label.test(node.textContent ?? '')) continue;
    const element = node.parentElement?.closest('button, a, [role="button"]') ?? node.parentElement;
    const box = element?.getBoundingClientRect();
    if (box && box.width > 0 && box.height > 0) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
  return null;
})()`;

/** Focuses and selects the first visible text field; true when there is one. */
const phoneField = `(() => {
  for (const element of document.querySelectorAll('input:not([type=hidden]), textarea, [contenteditable="true"], [role="textbox"]')) {
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    element.focus();
    if ('select' in element) element.select();
    return true;
  }
  return false;
})()`;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One isolated browser per panel host, shared between the two official sign-in pages.
 * The systemd service owns its temporary profile and removes it when the socket closes. */
export class WebLogin {
  private session: Session | null = null;

  constructor(
    private socket = '/run/openflux-panel/max-browser.sock',
    /** What the browser service runs; check again in case the packages were removed. */
    private required = () => ['/usr/bin/Xvfb', '/usr/bin/chromium'],
    /** How long to wait for a previous browser to quit, in reconnections `pause` ms apart. */
    private retry = { attempts: 30, pause: 1000, dropped: 2000 },
    private request = fetch,
    private now = Date.now,
  ) {}

  start(owner: string, account: string, phone: string) {
    return this.begin(owner, account, { provider: 'max', phone: maxPhone(phone) });
  }

  startMailru(owner: string, account: string, credentials?: MailruCredentials) {
    return this.begin(owner, account, { provider: 'mailru', credentials });
  }

  private begin(owner: string, account: string, login: SignIn) {
    const { provider } = login;
    const service = provider === 'max' ? 'MAX' : 'Mail.ru';
    if (!this.required().every((program) => existsSync(program)))
      throw new ApiError(
        409,
        provider + '_browser_missing',
        'На устройстве не установлен браузер для входа в ' +
          service +
          '. Установите его командой sudo apt-get install chromium xvfb',
      );
    if (this.session && this.session.owner !== owner)
      throw new ApiError(409, provider + '_browser_busy', 'Браузер панели уже используется. Повторите попытку позже');
    this.cancelOwner(owner);
    const attempt = randomUUID();
    const timer = setTimeout(() => this.cancel(account), lifetimeMs);
    timer.unref();
    const session: Session = {
      provider,
      service,
      owner,
      account,
      attempt,
      mouse: { x: 0, y: 0 },
      timer,
      ready: false,
      failed: false,
      closed: false,
      frameFailures: 0,
    };
    this.session = session;
    void this.open(session, login);
    return { attempt, width, height };
  }

  private async open(session: Session, login: SignIn) {
    let stage = 'connection';
    try {
      const cdp = await this.connect(session);
      if (!cdp) return;
      cdp.onClose(() => {
        if (!session.closed) session.failed = true;
      });
      stage = 'browser';
      const { targetId } = (await cdp.send('Target.createTarget', { url: 'about:blank' })) as { targetId: string };
      const { targetInfos } = (await cdp.send('Target.getTargets')) as {
        targetInfos: { targetId: string; type: string }[];
      };
      for (const other of targetInfos)
        if (other.type === 'page' && other.targetId !== targetId)
          await cdp.send('Target.closeTarget', { targetId: other.targetId }).catch(() => undefined);
      const { sessionId } = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })) as {
        sessionId: string;
      };
      const page = (method: string, params: Record<string, unknown> = {}, timeout?: number) =>
        cdp.send(method, params, sessionId, timeout);
      if (login.provider === 'max') {
        cdp.on((event) => {
          if (event.sessionId !== sessionId || event.method !== 'Network.responseReceived') return;
          const { type, response } = event.params as { type?: string; response?: { status?: number; url?: string } };
          const status = response?.status ?? 0;
          if (status < 400 || !['Document', 'XHR', 'Fetch'].includes(type ?? '')) return;
          try {
            const url = new URL(response?.url ?? '');
            if (!/(^|\.)(max\.ru|oneme\.ru|vk\.com|vk\.ru)$/.test(url.hostname)) return;
            log.warn(
              { host: url.hostname, path: url.pathname.replace(/\d{4,}/g, '[id]').slice(0, 100), status },
              'MAX web request rejected',
            );
          } catch {
            /* malformed URL */
          }
        });
      }
      await page('Network.enable');
      await page('Page.enable');
      await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      if (login.provider === 'max' && (await this.evaluate(cdp, sessionId, 'navigator.webdriver')))
        throw new Error('MAX browser is automated');
      if (session.closed) return;
      session.page = sessionId;
      stage = 'site';
      if (login.provider === 'mailru') {
        cdp.on((event) => {
          if (event.sessionId !== sessionId || event.method !== 'Page.frameNavigated') return;
          const frame = event.params.frame as { parentId?: string; url?: string };
          if (!frame || frame.parentId) return;
          // Keep the destination category only, never the URL with login parameters.
          const url = frame.url ?? '';
          session.mailPage = url.startsWith('https://cloud.mail.ru/')
            ? 'cloud'
            : /^https:\/\/(?:e\.mail\.ru\/|auth\.mail\.ru\/inbox(?:[/?#]|$))/.test(url)
              ? 'inbox'
              : 'other';
        });
        await page('Network.setExtraHTTPHeaders', { headers: { 'Accept-Language': 'ru-RU,ru;q=0.9' } });
        const result = await page('Page.navigate', { url: mailruLoginUrl }, 30_000);
        if (result.errorText) throw new Error('Mail.ru navigation failed');
        if (login.credentials) await fillMailru(cdp, sessionId, login.credentials).catch(() => undefined);
        return;
      }
      const loaded = new Promise<void>((resolve) =>
        cdp.on((event) => {
          if (event.sessionId === sessionId && event.method === 'Page.domContentEventFired') resolve();
        }),
      );
      await page('Page.navigate', { url: 'https://web.max.ru/' }, 30_000);
      await Promise.race([loaded, pause(30_000).then(() => Promise.reject(new Error('MAX site timed out')))]);
      // Best effort, as a person would: open the phone sign-in and type the number.
      for (let i = 0; i < 20 && !session.closed; i++) {
        const button = (await this.evaluate(cdp, sessionId, phoneButton)) as { x: number; y: number } | null;
        if (button) {
          await this.click(session, Math.round(button.x), Math.round(button.y));
          break;
        }
        await pause(500);
      }
      for (let i = 0; i < 10 && !session.closed; i++) {
        if (await this.evaluate(cdp, sessionId, phoneField)) {
          await page('Input.insertText', { text: login.phone });
          break;
        }
        await pause(500);
      }
    } catch (error) {
      if (!session.closed) {
        log.warn({ stage, provider: session.provider, ...errorKind(error) }, 'Login browser startup failed');
        session.failed = true;
      }
    } finally {
      session.ready = true;
      if (login.provider === 'mailru') login.credentials = undefined;
      if (session.closed || session.failed) session.cdp?.close();
    }
  }

  /**
   * A connection to a browser that has started. The service runs one browser at a time and
   * drops a connection at once while the previous browser is still quitting, which takes a
   * few seconds on a small board after the owner reopens the browser: wait for it.
   */
  private async connect(session: Session): Promise<Cdp | null> {
    for (let attempt = 1; ; attempt++) {
      const cdp = await Cdp.open(this.socket);
      session.cdp = cdp;
      if (session.closed) return null;
      const since = Date.now();
      try {
        // The browser starts with the connection: give a slow board time to bring it up.
        await cdp.send('Browser.getVersion', {}, undefined, 60_000);
        return cdp;
      } catch (error) {
        const dropped = cdp.closed && Date.now() - since < this.retry.dropped;
        if (session.closed) return null;
        if (!dropped || attempt >= this.retry.attempts) throw error;
        await pause(this.retry.pause);
      }
    }
  }

  private async evaluate(cdp: Cdp, sessionId: string, expression: string, timeout?: number) {
    const { result } = (await cdp.send(
      'Runtime.evaluate',
      { expression, returnByValue: true },
      sessionId,
      timeout,
    )) as { result?: { value?: unknown } };
    return result?.value;
  }

  private async mouse(session: Session, type: string, x: number, y: number, extra: Record<string, unknown> = {}) {
    session.mouse = { x, y };
    await session.cdp!.send('Input.dispatchMouseEvent', { type, x, y, ...extra }, session.page);
  }

  private async click(session: Session, x: number, y: number) {
    await this.mouse(session, 'mouseMoved', x, y);
    await this.mouse(session, 'mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 });
    await this.mouse(session, 'mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: 1 });
  }

  private expired(provider: WebProvider) {
    return new ApiError(409, provider + '_browser_expired', 'Сеанс входа истёк. Откройте браузер заново');
  }

  private get(owner: string, account: string, attempt: string, provider: WebProvider, renew = false) {
    const session = this.session;
    if (
      !session ||
      session.provider !== provider ||
      session.owner !== owner ||
      session.account !== account ||
      session.attempt !== attempt
    )
      throw this.expired(provider);
    if (renew) {
      clearTimeout(session.timer);
      session.timer = setTimeout(() => this.cancel(account), lifetimeMs);
      session.timer.unref();
    }
    return session;
  }

  async frame(
    owner: string,
    account: string,
    attempt: string,
    provider: WebProvider = 'max',
  ): Promise<
    | { stage: 'loading' }
    | { stage: 'waiting'; image: string }
    | { stage: 'done'; profile: MaxProfile }
    | { stage: 'done'; cookies: string }
  > {
    const session = this.get(owner, account, attempt, provider);
    if (!session.ready) return { stage: 'loading' };
    if (session.failed) {
      this.cancel(account);
      throw new ApiError(
        503,
        session.provider + '_browser_failed',
        'Не удалось загрузить сайт ' + session.service + ' на сервере. Откройте браузер заново',
      );
    }
    const { cdp, page } = session;
    if (!cdp || !page)
      throw new ApiError(
        503,
        session.provider + '_browser_failed',
        'Браузер ' + session.service + ' ещё не готов. Повторите попытку',
      );
    try {
      if (session.provider === 'mailru') {
        if (session.verifying || (session.verifyAfter && this.now() < session.verifyAfter)) return { stage: 'loading' };
        const jar = await cloudCookies(cdp, page);
        if (jar) {
          // Mail may issue Mpop before the Cloud redirect has finished. Read the updated
          // browser cookies on each retry. Never resubmit the password or create a document.
          // A login through an alternative method can still land in the inbox.
          // Only redirect from a known mail destination, never interrupt a challenge.
          if (!jar.sdcs && session.mailPage === 'inbox' && !session.openedCloud) {
            session.openedCloud = true;
            session.signedInAt = this.now();
            session.verifyAfter = this.now() + 3000;
            log.info('Opening Mail.ru Cloud after inbox redirect');
            const result = await cdp.send('Page.navigate', { url: cloudHome }, page, 10000);
            if (result.errorText)
              throw new ApiError(502, 'cloud_navigation_failed', 'Не удалось открыть Облако Mail.ru после входа.');
            return { stage: 'loading' };
          }
          session.signedInAt ??= this.now();
          if (!jar.sdcs && this.now() - session.signedInAt < 3000) return { stage: 'loading' };
          if (session.verifying || session.closed) return { stage: 'loading' };
          session.verifying = true;
          session.checks = (session.checks ?? 0) + 1;
          try {
            const cookies = await verifiedMailruExport(jar, this.request, session.mailPage);
            if (session.closed) throw this.expired(provider);
            log.info({ checks: session.checks, sdcs: !!jar.sdcs }, 'Mail.ru Cloud session confirmed');
            this.cancel(account);
            return { stage: 'done', cookies };
          } catch (error) {
            if (session.closed) throw this.expired(provider);
            if (!(error instanceof ApiError) || error.code !== 'mailru_session_failed' || session.checks >= 4)
              throw error;
            session.verifyAfter = this.now() + 3000 * session.checks;
            return { stage: 'loading' };
          } finally {
            session.verifying = false;
          }
        }
        session.signedInAt = undefined;
        session.checks = 0;
      } else {
        const raw = await this.evaluate(cdp, page, `localStorage.getItem('__oneme_auth')`).catch(() => null);
        const profile = webProfile(raw);
        if (profile) {
          this.cancel(account);
          return { stage: 'done', profile };
        }
      }
      const { data } = (await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, page, 8000)) as {
        data: string;
      };
      session.frameFailures = 0;
      return { stage: 'waiting', image: 'data:image/jpeg;base64,' + data };
    } catch (error) {
      // Signed in or cancelled while this frame was on its way: the browser was closed on purpose.
      if (session.closed) throw this.expired(provider);
      if (error instanceof ApiError) {
        this.cancel(account);
        throw error;
      }
      if (cdp.closed || (provider === 'mailru' && session.frameFailures >= 9)) {
        this.cancel(account);
        throw new ApiError(
          503,
          session.provider + '_browser_failed',
          'Браузер ' + session.service + ' закрылся. Откройте его заново',
        );
      }
      session.frameFailures++;
      if (session.frameFailures === 1 || session.frameFailures % 10 === 0)
        log.warn({ failures: session.frameFailures, ...errorKind(error) }, 'Login browser frame delayed');
      return { stage: 'loading' };
    }
  }

  async input(owner: string, account: string, attempt: string, action: WebAction, provider: WebProvider = 'max') {
    const session = this.get(owner, account, attempt, provider, true);
    if (!session.ready || !session.cdp || !session.page)
      throw new ApiError(409, session.provider + '_browser_loading', 'Дождитесь загрузки браузера ' + session.service);
    const { x, y, to_x, to_y, delta_y, value } = action;
    const coordinate = (n: unknown, max: number): n is number =>
      typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max;
    const send = (method: string, params: Record<string, unknown>) => session.cdp!.send(method, params, session.page);
    try {
      if (action.kind === 'click' && coordinate(x, width) && coordinate(y, height)) await this.click(session, x, y);
      else if (
        action.kind === 'drag' &&
        coordinate(x, width) &&
        coordinate(y, height) &&
        coordinate(to_x, width) &&
        coordinate(to_y, height)
      ) {
        await this.mouse(session, 'mouseMoved', x, y);
        await this.mouse(session, 'mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 });
        for (let step = 1; step <= 8; step++)
          await this.mouse(
            session,
            'mouseMoved',
            Math.round(x + ((to_x - x) * step) / 8),
            Math.round(y + ((to_y - y) * step) / 8),
            { button: 'left', buttons: 1 },
          );
        await this.mouse(session, 'mouseReleased', to_x, to_y, { button: 'left', buttons: 0, clickCount: 1 });
      } else if (
        action.kind === 'scroll' &&
        typeof delta_y === 'number' &&
        Number.isFinite(delta_y) &&
        Math.abs(delta_y) <= 1500
      )
        await this.mouse(session, 'mouseWheel', session.mouse.x, session.mouse.y, { deltaX: 0, deltaY: delta_y });
      else if (action.kind === 'key' && typeof value === 'string' && Object.hasOwn(keys, value)) {
        const key = keys[value]!;
        const common = { key: value, code: key.code, windowsVirtualKeyCode: key.keyCode };
        await send('Input.dispatchKeyEvent', { type: 'keyDown', ...common, ...(key.text ? { text: key.text } : {}) });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
      } else if (action.kind === 'text' && typeof value === 'string' && value.length > 0 && value.length <= 100)
        await send('Input.insertText', { text: value });
      else
        throw new ApiError(
          400,
          'invalid_' + session.provider + '_browser_input',
          'Некорректное действие в браузере ' + session.service,
        );
      return { ok: true };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (session.closed) throw this.expired(provider);
      throw new ApiError(
        503,
        session.provider + '_browser_failed',
        'Браузер ' + session.service + ' перестал отвечать. Откройте его заново',
      );
    }
  }

  cancel(account: string) {
    const session = this.session;
    if (!session || session.account !== account) return;
    this.session = null;
    session.closed = true;
    clearTimeout(session.timer);
    // The browser quits when its connection closes; the service then stops and its /tmp goes.
    session.cdp?.close();
  }

  cancelOwner(owner: string) {
    if (this.session?.owner === owner) this.cancel(this.session.account);
  }

  cancelAttempt(owner: string, account: string, attempt: string) {
    if (this.session?.owner === owner && this.session.account === account && this.session.attempt === attempt)
      this.cancel(account);
  }

  close() {
    if (this.session) this.cancel(this.session.account);
  }
}
