import { identifier } from '../node-files.js';
import { ApiError } from '../errors.js';
import { qrDataUrl } from '../qr.js';
import { Session, identity, parseCookies, cookiesText, YandexError, type Identity } from './session.js';
import { isObject, str } from '../json.js';
import type { YandexLoginStart, YandexLoginState, YandexLoginStatus } from '../../../shared/yandex.js';

interface Attempt {
  id: string;
  owner: string;
  state: YandexLoginState;
  expires_at: number;
  session: Session;
  abort: AbortController;
  timer: ReturnType<typeof setInterval>;
  link?: string;
  qr?: string;
  user?: Identity;
  error?: string;
}
export class YandexLogin {
  private current?: Attempt;
  private lastStart = -Infinity;
  constructor(
    private verify: (user: Identity) => void,
    private ownerValid: (owner: string) => boolean,
    private factory = () => new Session(),
    private qr = qrDataUrl,
    private ttl = 300000,
    private interval = 3000,
    private cooldown = 10000,
  ) {}
  private clear(a: Attempt) {
    a.abort.abort();
    clearInterval(a.timer);
    a.session.clear();
    delete a.link;
    delete a.qr;
    delete a.user;
  }
  private alive(a: Attempt) {
    if (a.abort.signal.aborted) return false;
    if (Date.now() >= a.expires_at || !this.ownerValid(a.owner)) {
      a.state = 'expired';
      this.clear(a);
      return false;
    }
    return true;
  }
  private get(owner: string, id: string) {
    const a = this.current;
    if (!a || a.owner !== owner || a.id !== id)
      throw new ApiError(404, 'login_attempt_missing', 'Попытка входа не найдена');
    this.alive(a);
    return a;
  }
  start(owner: string): YandexLoginStart {
    const old = this.current;
    if (old && this.alive(old) && old.owner !== owner)
      throw new ApiError(409, 'login_busy', 'В другой сессии панели уже начат вход');
    if (Date.now() - this.lastStart < this.cooldown)
      throw new ApiError(429, 'login_cooldown', 'Повторное начало входа возможно через 10 секунд');
    if (old) this.clear(old);
    const a = {
      id: identifier(),
      owner,
      state: 'starting',
      expires_at: Date.now() + this.ttl,
      session: this.factory(),
      abort: new AbortController(),
    } as Attempt;
    a.timer = setInterval(() => this.alive(a), Math.min(1000, this.ttl));
    a.timer.unref();
    this.current = a;
    this.lastStart = Date.now();
    void this.work(a);
    return { attempt_id: a.id, state: a.state, expires_at: a.expires_at };
  }
  status(owner: string, id: string): YandexLoginStatus {
    const a = this.get(owner, id);
    return {
      state: a.state,
      expires_at: a.expires_at,
      ...(a.state === 'waiting' ? { link: a.link, qr: a.qr } : {}),
      ...(a.state === 'confirmed' ? { user: a.user } : {}),
      ...(a.error ? { error: a.error } : {}),
    };
  }
  cancel(owner: string, id: string) {
    const a = this.get(owner, id);
    a.state = 'cancelled';
    this.clear(a);
    return { ok: true };
  }
  cancelOwner(owner: string) {
    if (this.current?.owner === owner) this.cancel(owner, this.current.id);
  }
  accept<T>(owner: string, id: string, save: (session: Session, user: Identity) => T): T {
    const a = this.get(owner, id);
    if (a.state !== 'confirmed' || !a.user)
      throw new ApiError(409, 'login_not_confirmed', 'Подтвердите вход или начните новую попытку');
    try {
      this.verify(a.user);
      const result = save(a.session, a.user);
      a.state = 'done';
      return result;
    } catch (error) {
      // A probe or another node job can temporarily hold the account gate. Keep the
      // confirmed session in memory until its original deadline so saving can be retried.
      if (error instanceof ApiError && ['account_busy', 'nodes_busy', 'resource_busy'].includes(error.code))
        throw error;
      a.state = 'error';
      a.error = 'Не удалось сохранить вход. Проверьте состояние аккаунта.';
      throw error;
    } finally {
      if (a.state !== 'confirmed') this.clear(a);
    }
  }
  close() {
    if (this.current) {
      this.current.state = 'cancelled';
      this.clear(this.current);
    }
  }
  private async work(a: Attempt) {
    const base = 'https://passport.yandex.ru/pwl-yandex',
      headers: Record<string, string> = {};
    // A cancelled attempt stops at the next request, before and after it.
    const alive = async <T>(call: () => Promise<T>) => {
      if (!this.alive(a)) throw Error();
      const result = await call();
      if (!this.alive(a)) throw Error();
      return result;
    };
    const options = (form: boolean) => ({ headers, form, signal: a.abort.signal });
    const page = (path: string, data?: Record<string, unknown>, form = false) =>
      alive(() => a.session.request(base + path, data, options(form)));
    const api = async (path: string, data?: Record<string, unknown>, form = false) => {
      const result = await alive(() => a.session.json(base + path, data, options(form)));
      if (!isObject(result) || result.status === 'error')
        throw new YandexError('Яндекс не разрешил вход. Повторите позднее или пройдите проверку в браузере.');
      return result;
    };
    try {
      const csrf = (await page('')).match(/__CSRF__\s*=\s*"([^"]+)"/)?.[1];
      if (!csrf) throw new YandexError('Страница входа Яндекса изменилась или требует проверки');
      headers['X-CSRF-Token'] = csrf;
      const auth = await api('/api/passport/auth/password/submit', { retpath: 'https://passport.yandex.ru/' });
      const trackId = str(auth.track_id);
      if (!trackId) throw new YandexError('Яндекс не выдал попытку входа');
      const code = await api(
        '/api/passport/auth/magic/code',
        { location_id: '0', magic_track_id: trackId, track_id: '' },
        true,
      );
      let link: URL;
      try {
        link = new URL(str(code.link) ?? '');
      } catch {
        throw new YandexError('Яндекс не выдал ссылку входа');
      }
      if (
        link.protocol !== 'https:' ||
        link.username ||
        link.password ||
        link.port ||
        !['passport.yandex.ru', 'ya.ru', 'yandex.ru'].includes(link.hostname)
      )
        throw new YandexError('Яндекс вернул неожиданный адрес подтверждения');
      const qr = await this.qr(link.href);
      if (!this.alive(a)) return;
      a.state = 'waiting';
      a.link = link.href;
      a.qr = qr;
      while (this.alive(a)) {
        const status = await api('/api/passport/auth/magic/code/status', auth),
          state = str(status.state) ?? '';
        if (['expired', 'otp_auth_expired'].includes(state)) {
          a.state = 'expired';
          this.clear(a);
          return;
        }
        if (['rejected', 'otp_auth_rejected', 'cancelled'].includes(state))
          throw new YandexError('Вход отклонён в Яндексе');
        if (state === 'otp_auth_finished') {
          const sessionTrack = str(status.trackId);
          if (!sessionTrack) throw new YandexError('Яндекс не вернул подтверждение сессии');
          await page('/api/passport/sessions/get_session', { track_id: sessionTrack }, true);
          parseCookies(cookiesText(a.session.jar)).removeAllCookiesSync();
          const user = await identity(a.session, a.abort.signal);
          this.verify(user);
          if (!this.alive(a)) return;
          a.user = user;
          a.state = 'confirmed';
          delete a.link;
          delete a.qr;
          return;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, this.interval);
          function done() {
            clearTimeout(timer);
            a.abort.signal.removeEventListener('abort', done);
            resolve();
          }
          a.abort.signal.addEventListener('abort', done, { once: true });
        });
      }
    } catch (error) {
      if (this.alive(a)) {
        a.state = 'error';
        a.error = error instanceof YandexError ? error.message : 'Не удалось выполнить вход. Повторите позднее.';
        this.clear(a);
      }
    } finally {
      if (a.state !== 'confirmed') a.session.clear();
    }
  }
}
