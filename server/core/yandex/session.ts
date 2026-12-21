import { Cookie, CookieJar } from 'tough-cookie';
import { ApiError } from '../errors.js';
import { errorKind, log } from '../log.js';
import { idText, obj, parseOutside, str, type JsonObject } from '../json.js';
import type { YandexIdentity } from '../../../shared/yandex.js';

export class YandexError extends ApiError {
  created_url?: string;
  created_path?: string;
  constructor(
    message: string,
    readonly step = '',
  ) {
    super(502, 'yandex_error', message);
  }
}
const domains = ['yandex.ru', 'yandex.com', 'yandex.net'];
export const yandexDomain = (domain: string) => domains.some((d) => domain === d || domain.endsWith('.' + d));
export function safeUrl(value: string) {
  try {
    const u = new URL(value);
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      [...domains, 'yadi.sk'].some((d) => u.hostname === d || u.hostname.endsWith('.' + d))
    );
  } catch {
    return false;
  }
}
export function parseCookies(text: string): CookieJar {
  const jar = new CookieJar();
  try {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 48000 || text.includes('\0')) throw Error();
    for (let line of text.split(/\r?\n/)) {
      const httpOnly = line.startsWith('#HttpOnly_');
      if (httpOnly) line = line.slice(10);
      else if (!line.trim() || line.startsWith('#')) continue;
      const f = line.split('\t');
      if (f.length !== 7) throw Error();
      const [raw, include, path, secure, expires, key, value] = f as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      if (
        !['TRUE', 'FALSE'].includes(include) ||
        !['TRUE', 'FALSE'].includes(secure) ||
        !path.startsWith('/') ||
        !/^\d+$/.test(expires) ||
        !key ||
        /[\x00-\x1f\x7f;]/.test(key + value)
      )
        throw Error();
      const domain = raw.replace(/^\./, '').toLowerCase();
      if (!yandexDomain(domain)) continue;
      const expiry = Number(expires);
      if (!Number.isSafeInteger(expiry) || expiry > 8640000000000) throw Error();
      jar.setCookieSync(
        new Cookie({
          key,
          value,
          domain,
          path,
          secure: secure === 'TRUE',
          httpOnly,
          hostOnly: include === 'FALSE',
          expires: expiry ? new Date(expiry * 1000) : 'Infinity',
        }),
        'https://' + domain + path,
      );
    }
    if (
      !(jar.serializeSync()?.cookies ?? []).some((c) => c.key === 'Session_id' && c.domain === 'yandex.ru' && c.value)
    )
      throw Error();
    return jar;
  } catch {
    jar.removeAllCookiesSync();
    throw new YandexError('Нужны cookies в формате Netscape с Session_id для yandex.ru');
  }
}
export function cookiesText(jar: CookieJar) {
  return (
    '# Netscape HTTP Cookie File\n' +
    (jar.serializeSync()?.cookies ?? [])
      .map((c) => Cookie.fromJSON(c)!)
      .filter((c) => c && yandexDomain(c.domain ?? '') && (c.expiryTime() ?? Infinity) > Date.now())
      .map((c) => {
        const deadline = c.expiryTime() ?? Infinity;
        const expiry = Number.isFinite(deadline) ? Math.floor(deadline / 1000) : 0;
        return [
          (c.httpOnly ? '#HttpOnly_' : '') + (c.hostOnly ? '' : '.') + c.domain,
          c.hostOnly ? 'FALSE' : 'TRUE',
          c.path ?? '/',
          c.secure ? 'TRUE' : 'FALSE',
          expiry,
          c.key,
          c.value,
        ].join('\t');
      })
      .join('\n') +
    '\n'
  );
}
/** JSON embedded in a page as `<script id="…">`; its fields are not checked. */
export function scriptJson(page: string, id: string): unknown {
  for (const match of page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (new RegExp('\\bid\\s*=\\s*["\']' + id + '["\']', 'i').test(match[1]!)) {
      try {
        return parseOutside(match[2]!);
      } catch {
        break;
      }
    }
  }
  throw new YandexError('Не удалось разобрать страницу Яндекса');
}
/** The first value of `key` anywhere in parsed JSON, depth first. */
export function findValue(data: unknown, key: string, depth = 0): unknown {
  if (!data || typeof data !== 'object' || depth > 40) return undefined;
  if (Object.hasOwn(data, key)) return (data as JsonObject)[key];
  for (const value of Object.values(data)) {
    const found = findValue(value, key, depth + 1);
    if (found !== undefined) return found;
  }
}
export interface RequestOptions {
  form?: boolean;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  allowSignedOut?: boolean;
}
export class Session {
  constructor(
    readonly jar = new CookieJar(),
    private fetcher: typeof fetch = fetch,
  ) {}
  clear() {
    this.jar.removeAllCookiesSync();
  }
  clone() {
    return new Session(this.jar.cloneSync(), this.fetcher);
  }
  async response(
    address: string,
    data?: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<{ page: string; url: string; status: number }> {
    let url = address,
      body =
        data === undefined
          ? undefined
          : options.form
            ? new URLSearchParams(Object.entries(data).map(([k, v]) => [k, String(v)])).toString()
            : JSON.stringify(data);
    const signal = AbortSignal.any([AbortSignal.timeout(30000), ...(options.signal ? [options.signal] : [])]);
    const original = new URL(address).origin;
    try {
      for (let redirect = 0; redirect < 12; redirect++) {
        signal.throwIfAborted();
        if (!safeUrl(url)) throw new YandexError('Яндекс вернул недопустимый адрес перехода');
        const sameOrigin = new URL(url).origin === original;
        const headers: Record<string, string> = {
          'User-Agent': 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          ...(sameOrigin ? options.headers : {}),
        };
        if (body !== undefined)
          headers['Content-Type'] = options.form ? 'application/x-www-form-urlencoded' : 'application/json';
        const cookie = this.jar.getCookieStringSync(url);
        if (cookie) headers.Cookie = cookie;
        const response = await this.fetcher(url, {
          method: body === undefined ? 'GET' : 'POST',
          body,
          headers,
          signal,
          redirect: 'manual',
        });
        signal.throwIfAborted();
        for (const value of response.headers.getSetCookie()) this.jar.setCookieSync(value, url, { ignoreError: true });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          const target = response.headers.get('location');
          if (!target) throw new YandexError('Нет адреса перехода Яндекса');
          const next = new URL(target, url).href;
          // Never forward a POST body or authentication headers to another origin.
          if (![307, 308].includes(response.status) || new URL(next).origin !== new URL(url).origin) body = undefined;
          url = next;
          continue;
        }
        if (!response.ok && !(options.allowSignedOut && response.status === 401)) {
          await response.body?.cancel();
          throw new YandexError(
            'Яндекс отклонил запрос (HTTP ' + response.status + '). Проверьте вход или повторите позднее.',
          );
        }
        let size = 0;
        const chunks: Uint8Array[] = [];
        if (response.body)
          for await (const chunk of response.body) {
            size += chunk.length;
            if (size > 8 * 1024 * 1024) throw new YandexError('Слишком большой ответ Яндекса');
            chunks.push(chunk);
          }
        signal.throwIfAborted();
        const page = Buffer.concat(chunks).toString('utf8');
        if (url.includes('showcaptcha') || page.includes('SmartCaptcha'))
          throw new YandexError('Яндекс просит пройти проверку. Повторите позднее в браузере.');
        if (
          !options.allowSignedOut &&
          new URL(url).hostname === 'passport.yandex.ru' &&
          new URL(address).hostname !== 'passport.yandex.ru'
        )
          throw new YandexError('Вход в Яндекс устарел. Войдите заново.');
        return { page, url, status: response.status };
      }
      throw new YandexError('Слишком много переходов Яндекса');
    } catch (error) {
      if (error instanceof YandexError) throw error;
      throw new YandexError('Нет ответа Яндекса. Проверьте соединение и повторите позднее.');
    }
  }
  async request(url: string, data?: Record<string, unknown>, options: RequestOptions = {}) {
    return (await this.response(url, data, options)).page;
  }
  async json(url: string, data?: Record<string, unknown>, options: RequestOptions = {}): Promise<unknown> {
    const page = await this.request(url, data, options);
    try {
      return parseOutside(page);
    } catch {
      throw new YandexError('Яндекс вернул неожиданный ответ вместо JSON');
    }
  }
  async diskConfig(signal?: AbortSignal) {
    const config = scriptJson(
      await this.request('https://disk.yandex.ru/client/disk', undefined, { signal }),
      'preloaded-data',
    );
    if (!findValue(config, 'skExternal')) throw new YandexError('Вход в Яндекс устарел. Войдите заново.');
    return config;
  }
}
export type Identity = YandexIdentity;
export async function identity(session: Session, signal?: AbortSignal): Promise<Identity> {
  const user = obj(obj(await session.diskConfig(signal)).userCurrent);
  const uid = idText(user.uid),
    login = str(user.login);
  if (!user.auth || !uid || !/^\d{1,20}$/.test(uid) || !login) throw new YandexError('Яндекс не подтвердил аккаунт');
  return { uid, login, name: str(user.name) ?? login };
}
export async function revokeCurrent(session: Session, uid: string): Promise<boolean> {
  if (!/^\d{1,20}$/.test(uid)) return false;
  const original = session.clone();
  try {
    const yu = session.jar.getCookiesSync('https://yandex.ru/').find((c) => c.key === 'yandexuid')?.value ?? '';
    const query = new URLSearchParams({
      mode: 'embeddedauth',
      action: 'logout',
      origin: 'disk_web',
      retpath: 'https://disk.yandex.ru/client/disk',
      uid,
      yu,
    });
    try {
      await session.request('https://passport.yandex.ru/passport/?' + query.toString());
    } catch (error) {
      // Delivery may have succeeded: the probes below decide.
      log.debug({ cause: errorKind(error) }, 'Yandex logout request failed');
    }
    for (let i = 0; i < 3; i++) {
      const probe = original.clone();
      try {
        const r = await probe.response('https://disk.yandex.ru/client/disk', undefined, { allowSignedOut: true }),
          u = new URL(r.url);
        if (r.status === 401 || (u.hostname === 'passport.yandex.ru' && ['/auth', '/auth/'].includes(u.pathname)))
          return true;
        if (
          u.hostname === 'disk.yandex.ru' &&
          obj(obj(scriptJson(r.page, 'preloaded-data')).userCurrent).auth === false
        )
          return true;
      } catch (error) {
        // Uncertainty is not success.
        log.debug({ cause: errorKind(error) }, 'Yandex logout probe failed');
      } finally {
        probe.clear();
      }
      if (i < 2) await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  } finally {
    original.clear();
  }
}
