import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CookieJar } from 'tough-cookie';
import { cupsRoomUrl } from './adapters.js';
import { ApiError } from './errors.js';
import { requireProfile } from './account-profiles.js';
import { atomicWrite, privateRead } from './node-files.js';
import { Jobs, resourceLocked, type JobHandler, type StoredJob } from './jobs.js';
import type { Registry } from './registry.js';
import { num, obj, parseOwn, str } from './json.js';

const origin = 'https://interview.cups.online';
type Session = { id: number; email: string; jar: ReturnType<CookieJar['serializeSync']> };
/** What a room job saves in its payload: the room link, or why it was not created. */
type Result = { url?: string; error?: string; retryable?: boolean };
const sessionPath = (registry: Registry, id: string) => join(registry.layout.accountDirectory(id), 'cups.json');
export const cupsConfigured = (registry: Registry, id: string) => existsSync(sessionPath(registry, id));

async function call(jar: CookieJar, path: string, init: RequestInit = {}) {
  const url = origin + path;
  const response = await fetch(url, {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
    headers: {
      Cookie: jar.getCookieStringSync(url),
      Origin: origin,
      Referer: origin + '/live-coding/auth/',
      'X-Requested-With': 'XMLHttpRequest',
      ...init.headers,
    },
  });
  for (const cookie of response.headers.getSetCookie()) jar.setCookieSync(cookie, url, { ignoreError: true });
  if (response.status === 429)
    throw new ApiError(429, 'cups_limit', 'Cups.online ограничил частоту запросов. Попробуйте позже.');
  return response;
}
async function identity(jar: CookieJar) {
  const response = await call(jar, '/live-coding/profile/');
  const profile = obj(response.ok ? await response.json().catch(() => null) : null);
  const id = num(profile.id),
    email = str(profile.email);
  if (id === undefined || !Number.isSafeInteger(id) || !email)
    throw new ApiError(409, 'cups_session', 'Войдите в аккаунт Cups.online ещё раз.');
  return { id, email };
}
export class Cups {
  private signingIn = new Set<string>();
  constructor(
    private registry: Registry,
    private jobs: Jobs,
  ) {}
  loggingIn() {
    return this.signingIn.size > 0;
  }
  busy(id: string) {
    return this.signingIn.has(id) || this.registry.transaction((db) => resourceLocked(db, 'account:' + id));
  }
  async login(id: string, email: string, password: string) {
    requireProfile(this.registry, id, 'cups');
    if (this.busy(id)) throw new ApiError(409, 'account_busy', 'Дождитесь завершения операции Cups.online.');
    this.signingIn.add(id);
    try {
      const jar = new CookieJar();
      const page = await call(jar, '/live-coding/auth/');
      await page.body?.cancel();
      const csrf = jar.getCookiesSync(origin + '/api_v2/login/').find((c) => c.key === 'csrftoken');
      if (!csrf) throw new ApiError(502, 'cups_unavailable', 'Редактор Cups.online недоступен.');
      const login = await call(jar, '/api_v2/login/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf.value },
        body: JSON.stringify({ email, password }),
      });
      if (!login.ok && login.status !== 302)
        throw new ApiError(400, 'cups_login', 'Cups.online отклонил вход. Проверьте email и пароль.');
      if (login.ok && obj(await login.json().catch(() => null)).needed_verification)
        throw new ApiError(409, 'cups_verification', 'Cups.online требует дополнительного подтверждения входа.');
      const profile = await identity(jar);
      if (profile.email.toLowerCase() !== email.toLowerCase())
        throw new ApiError(409, 'cups_identity', 'Cups.online вернул другой профиль.');
      const file = sessionPath(this.registry, id);
      if (existsSync(file) && parseOwn<Session>(privateRead(file).toString()).id !== profile.id)
        throw new ApiError(409, 'cups_identity', 'Для другого пользователя создайте отдельный профиль.');
      mkdirSync(this.registry.layout.accountDirectory(id), { recursive: true, mode: 0o700 });
      atomicWrite(file, JSON.stringify({ id: profile.id, email: profile.email, jar: jar.serializeSync() }));
      return { ok: true };
    } finally {
      this.signingIn.delete(id);
    }
  }
  enqueue(owner: string, key: string, id: string, name: string) {
    const request = JSON.stringify(['cups.resource', id, name]);
    const replay = this.jobs.replay(owner, key, request);
    if (replay) return replay;
    requireProfile(this.registry, id, 'cups');
    if (this.busy(id) || !cupsConfigured(this.registry, id))
      throw new ApiError(409, 'cups_account', 'Проверьте вход и дождитесь завершения операций аккаунта Cups.online.');
    return this.jobs.enqueue(owner, key, request, () => ({
      kind: 'cups.resource',
      resource: 'account:' + id,
      payload: {},
    }));
  }
  result(owner: string, id: string, jobId: string) {
    const job = this.jobs.get(owner, jobId);
    if (job.kind !== 'cups.resource' || job.resource !== 'account:' + id)
      throw new ApiError(404, 'not_found', 'Задание Cups.online не найдено.');
    const { url, error, retryable } = parseOwn<Result>(job.payload);
    return {
      state: job.state,
      retryable: retryable === true,
      resource: url ? { url } : undefined,
      error: error ?? (job.state === 'interrupted' ? 'Проверьте «Мои комнаты» в Cups.online.' : undefined),
    };
  }
  handler(): JobHandler {
    return {
      uncertain: false,
      run: (job) => this.create(job),
      reconcile: async (job) => (parseOwn<Result>(job.payload).url ? true : 'safe'),
    };
  }
  private async create(job: StoredJob) {
    const save = (value: Result) =>
      this.registry.transaction((db) =>
        db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(value), job.id),
      );
    let retryable = true;
    try {
      const session = parseOwn<Session>(privateRead(sessionPath(this.registry, job.resource.slice(8))).toString());
      const jar = CookieJar.deserializeSync(session.jar);
      if ((await identity(jar)).id !== session.id)
        throw new ApiError(409, 'cups_identity', 'Войдите в выбранный аккаунт ещё раз.');
      retryable = false;
      const response = await call(jar, '/live-coding/');
      if (!response.ok) throw Error('Room unavailable');
      const room = obj(obj(await response.json()).room);
      const url = origin + '/live-coding/?room=' + (str(room.uuid) ?? '');
      if (room.creator_user_id !== session.id || !cupsRoomUrl.test(url)) throw Error('Room ownership unavailable');
      save({ url });
    } catch (error) {
      save({
        retryable,
        error:
          error instanceof ApiError
            ? error.message
            : 'Не удалось подтвердить создание комнаты. Проверьте «Мои комнаты» в Cups.online.',
      });
      throw error;
    }
  }
}
