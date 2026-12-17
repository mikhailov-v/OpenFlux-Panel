import { timingSafeEqual } from 'node:crypto';
import type { PanelApp } from './context.js';
import { ApiError } from '../core/errors.js';
import { csrfToken } from '../core/auth.js';
import type { Backend } from '../backend.js';
import { sessionCookie } from './session.js';

/** Rejections worth an operator's attention: failed logins, throttling, CSRF and Host/Origin checks. */
const SECURITY_CODES = new Set([
  'invalid_password',
  'login_limited',
  'login_busy',
  'rate_limit',
  'csrf_rejected',
  'origin_rejected',
  'host_rejected',
]);
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const REQUESTS_PER_MINUTE = 300;
const TRACKED_CLIENTS = 512;

/** Loopback, private and link-local IPv4 addresses; the panel is never served to the Internet. */
export function localClient(ip: string) {
  ip = ip.replace(/^::ffff:/, '');
  if (ip === '::1') return true;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) return false;
  return (
    parts[0] === 127 ||
    parts[0] === 10 ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) ||
    (parts[0] === 169 && parts[1] === 254)
  );
}

/**
 * Error format of the whole API: `{ error, code }` with a Russian message; causes go to the log only.
 * Must be set before any route: routes keep the handler that exists when they are built,
 * and awaiting a plugin registration (static files) builds the routes declared so far.
 */
export function useErrorHandler(app: PanelApp) {
  app.setErrorHandler((error, request, reply) => {
    const where = { method: request.method, path: request.url.split('?')[0], ip: request.ip };
    if (error instanceof ApiError) {
      if (error.status >= 500) request.log.error({ ...where, code: error.code }, 'request failed');
      else if (SECURITY_CODES.has(error.code))
        request.log.warn({ ...where, event: 'access_denied', code: error.code }, 'request rejected');
      if (error.status === 429) reply.header('Retry-After', '60');
      return reply.code(error.status).send({ error: error.message, code: error.code });
    }
    const code = (error as { statusCode?: number })?.statusCode;
    const status = code && [400, 413, 415, 429].includes(code) ? code : 500;
    if (status === 500) request.log.error({ ...where, err: error }, 'unexpected error');
    return reply.code(status).send({
      error: status === 500 ? 'Не удалось выполнить запрос' : 'Некорректный запрос',
      code: status === 500 ? 'internal_error' : 'invalid_request',
    });
  });
}

/**
 * Checks every request before routing, in this order: security headers, local client and Host,
 * Origin, per-client rate limit, CSRF for changes, and a valid session for the API.
 */
export function useSecurity(app: PanelApp, backend: Backend, origin: URL | undefined) {
  const limits = new Map<string, { count: number; until: number }>();
  app.decorateRequest('sessionToken', undefined);
  app.addHook('onRequest', async (request, reply) => {
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Frame-Options', 'DENY')
      .header('Referrer-Policy', 'no-referrer')
      .header('Content-Security-Policy', CONTENT_SECURITY_POLICY)
      .header('Cache-Control', 'no-store');
    const host = request.headers.host ?? '';
    if (
      !localClient(request.ip) ||
      (origin ? host !== origin.host : !/^(127\.0\.0\.1|localhost)(:[0-9]{1,5})?$/.test(host))
    )
      throw new ApiError(403, 'host_rejected', 'Адрес панели не разрешён');
    const expected = origin?.origin ?? `http://${host}`;
    if (
      (request.headers.origin && request.headers.origin !== expected) ||
      request.headers['sec-fetch-site'] === 'cross-site'
    )
      throw new ApiError(403, 'origin_rejected', 'Запрос с другого сайта запрещён');
    const path = request.url.split('?')[0]!;
    if (path === '/api/health') return;
    if (path.startsWith('/api/')) {
      const now = Date.now();
      for (const [key, entry] of limits) if (entry.until <= now) limits.delete(key);
      if (!limits.has(request.ip)) {
        if (limits.size >= TRACKED_CLIENTS) throw new ApiError(429, 'rate_limit', 'Слишком много запросов');
        limits.set(request.ip, { count: 0, until: now + 60000 });
      }
      if (++limits.get(request.ip)!.count > REQUESTS_PER_MINUTE)
        throw new ApiError(429, 'rate_limit', 'Слишком много запросов');
    }
    request.sessionToken = sessionCookie(request.headers.cookie);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      if (request.headers['x-panel'] !== '1') throw new ApiError(403, 'csrf_rejected', 'Нет заголовка панели');
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? ''))
        throw new ApiError(415, 'json_required', 'Нужен JSON');
      if (path !== '/api/login') {
        const token = request.sessionToken;
        if (!token) throw new ApiError(401, 'login_required', 'Нужно войти');
        const provided = request.headers['x-csrf-token'];
        if (
          typeof provided !== 'string' ||
          !/^[a-f0-9]{64}$/.test(provided) ||
          !timingSafeEqual(Buffer.from(provided), Buffer.from(csrfToken(token)))
        )
          throw new ApiError(403, 'csrf_rejected', 'Обновите страницу и повторите запрос');
      }
    }
    if (path.startsWith('/api/') && !['/api/session', '/api/login'].includes(path)) {
      // Authorize even unknown API paths. Worker rechecks expiry before every operation.
      const session = await backend.session(request.sessionToken);
      if (!session.logged_in) throw new ApiError(401, 'login_required', 'Нужно войти');
    }
  });
}
