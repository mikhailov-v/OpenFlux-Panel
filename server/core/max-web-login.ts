import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { MaxProfile } from './account-profiles.js';
import { Cdp } from './cdp.js';
import { ApiError } from './errors.js';
import { maxPhone } from './max-login.js';
import { log, errorKind } from './log.js';

/** The page size; installer/max-browser starts its screen and window with the same. */
export const width = 760;
export const height = 750;
const lifetimeMs = 10 * 60 * 1000;

type Session = {
  owner: string;
  account: string;
  attempt: string;
  cdp?: Cdp;
  /** The CDP session of the MAX page. */
  page?: string;
  mouse: { x: number; y: number };
  timer: NodeJS.Timeout;
  ready: boolean;
  failed: boolean;
  closed: boolean;
  frameFailures: number;
};

export type MaxWebAction = {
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

/**
 * The official MAX website in a browser on the panel host, for the CAPTCHA that MAX shows only
 * there. The browser runs in its own service (installer/max-browser) as a user that cannot read
 * the panel's files; the panel reaches it through a socket only its group may open. Only pixels
 * and input events pass between the browser and the owner's screen.
 */
export class MaxWebLogin {
  private session: Session | null = null;

  constructor(
    private socket = '/run/openflux-panel-v2/max-browser.sock',
    /** What the browser service runs; the installer leaves them to the owner (docs/accounts.md). */
    private required = () => ['/usr/bin/Xvfb', '/usr/bin/chromium'],
    /** How long to wait for a previous browser to quit, in reconnections `pause` ms apart. */
    private retry = { attempts: 30, pause: 1000, dropped: 2000 },
  ) {}

  start(owner: string, account: string, phone: string) {
    const formattedPhone = maxPhone(phone);
    if (!this.required().every((program) => existsSync(program)))
      throw new ApiError(
        409,
        'max_browser_missing',
        'На устройстве не установлен браузер для входа в MAX. Установите его командой sudo apt-get install chromium xvfb',
      );
    if (this.session && this.session.owner !== owner)
      throw new ApiError(409, 'max_browser_busy', 'Браузер MAX уже используется. Повторите попытку позже');
    this.cancelOwner(owner);
    const attempt = randomUUID();
    const timer = setTimeout(() => this.cancel(account), lifetimeMs);
    timer.unref();
    const session: Session = {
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
    void this.open(session, formattedPhone);
    return { attempt, width, height };
  }

  private async open(session: Session, phone: string) {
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
      await page('Page.enable');
      await page('Network.enable');
      await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      if (await this.evaluate(cdp, sessionId, 'navigator.webdriver')) throw new Error('MAX browser is automated');
      if (session.closed) return;
      session.page = sessionId;
      stage = 'site';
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
          await page('Input.insertText', { text: phone });
          break;
        }
        await pause(500);
      }
    } catch (error) {
      if (!session.closed) {
        log.warn({ stage, ...errorKind(error) }, 'MAX browser startup failed');
        session.failed = true;
      }
    } finally {
      session.ready = true;
      if (session.closed) session.cdp?.close();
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

  private expired() {
    return new ApiError(409, 'max_browser_expired', 'Сеанс входа MAX истёк. Откройте браузер заново');
  }

  private get(owner: string, account: string, attempt: string, renew = false) {
    const session = this.session;
    if (!session || session.owner !== owner || session.account !== account || session.attempt !== attempt)
      throw this.expired();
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
  ): Promise<{ stage: 'loading' } | { stage: 'waiting'; image: string } | { stage: 'done'; profile: MaxProfile }> {
    const session = this.get(owner, account, attempt);
    if (!session.ready) return { stage: 'loading' };
    if (session.failed) {
      this.cancel(account);
      throw new ApiError(
        503,
        'max_browser_failed',
        'Не удалось загрузить сайт MAX на сервере. Откройте браузер заново',
      );
    }
    const { cdp, page } = session;
    if (!cdp || !page) throw new ApiError(503, 'max_browser_failed', 'Браузер MAX ещё не готов. Повторите попытку');
    try {
      const raw = await this.evaluate(cdp, page, `localStorage.getItem('__oneme_auth')`).catch(() => null);
      const profile = webProfile(raw);
      if (profile) {
        this.cancel(account);
        return { stage: 'done', profile };
      }
      const { data } = (await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, page, 8000)) as {
        data: string;
      };
      session.frameFailures = 0;
      return { stage: 'waiting', image: 'data:image/jpeg;base64,' + data };
    } catch (error) {
      // Signed in or cancelled while this frame was on its way: the browser was closed on purpose.
      if (session.closed) throw this.expired();
      if (cdp.closed) {
        this.cancel(account);
        throw new ApiError(503, 'max_browser_failed', 'Браузер MAX закрылся. Откройте его заново');
      }
      session.frameFailures++;
      if (session.frameFailures === 1 || session.frameFailures % 10 === 0)
        log.warn({ failures: session.frameFailures, ...errorKind(error) }, 'MAX browser frame delayed');
      return { stage: 'loading' };
    }
  }

  async input(owner: string, account: string, attempt: string, action: MaxWebAction) {
    const session = this.get(owner, account, attempt, true);
    if (!session.cdp || !session.page)
      throw new ApiError(409, 'max_browser_loading', 'Дождитесь загрузки браузера MAX');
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
      else throw new ApiError(400, 'invalid_max_browser_input', 'Некорректное действие в браузере MAX');
      return { ok: true };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (session.closed) throw this.expired();
      throw new ApiError(503, 'max_browser_failed', 'Браузер MAX перестал отвечать. Откройте его заново');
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
