import { SESSION_SECONDS } from '../core/auth.js';
import type { PanelApp, RouteContext } from '../http/context.js';
import { object, password } from '../http/schemas.js';
import { checkPasswordBytes, sessionHeader } from '../http/session.js';

/** Login, logout, password change and other actions on the panel itself. */
export function authRoutes(app: PanelApp, { call, backend, secure }: RouteContext) {
  const clearCookie = sessionHeader(null, 0, secure);

  app.get('/api/session', async (request) => backend.session(request.sessionToken));

  app.post<{ Body: { password: string } }>(
    '/api/login',
    { schema: { body: object({ password }) } },
    async (request, reply) => {
      checkPasswordBytes(request.body.password);
      const result = await backend.login(request.body.password, request.ip, request.sessionToken);
      reply.header('Set-Cookie', sessionHeader(result.token, SESSION_SECONDS, secure));
      request.log.info({ event: 'login', ip: request.ip }, 'panel login');
      return { ok: true, csrf: result.csrf };
    },
  );

  app.post('/api/logout', { schema: { body: object({}) } }, async (request, reply) => {
    const result = await call(request, 'logout');
    request.log.info({ event: 'logout', ip: request.ip }, 'panel logout');
    reply.header('Set-Cookie', clearCookie);
    return result;
  });

  app.post<{ Body: { current_password: string; new_password: string } }>(
    '/api/password',
    {
      schema: {
        body: object({ current_password: password, new_password: { ...password, minLength: 8 } }),
      },
    },
    async (request, reply) => {
      checkPasswordBytes(request.body.current_password, request.body.new_password);
      const result = await call(
        request,
        'change-password',
        request.body.current_password,
        request.body.new_password,
        request.ip,
      );
      request.log.info({ event: 'password_changed', ip: request.ip }, 'panel password changed; sessions revoked');
      reply.header('Set-Cookie', clearCookie);
      return result;
    },
  );

  app.post<{ Body: { password: string; version: string } }>(
    '/api/panel/updates/install',
    {
      schema: {
        body: object({
          password,
          version: { type: 'string', pattern: '^[0-9]{1,4}\\.[0-9]{1,4}\\.[0-9]{1,4}$', maxLength: 14 },
        }),
      },
    },
    async (request, reply) => {
      checkPasswordBytes(request.body.password);
      const result = await call(
        request,
        'panel-update-install',
        request.body.password,
        request.ip,
        request.body.version,
      );
      request.log.info({ event: 'panel_update_started', version: result.version }, 'panel update started');
      return reply.code(202).send(result);
    },
  );

  app.get('/api/version', async (request) => call(request, 'version'));

  app.post<{ Body: { password: string } }>(
    '/api/backup',
    { schema: { body: object({ password }) } },
    async (request, reply) => {
      checkPasswordBytes(request.body.password);
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished)
          request.log.info({ event: 'backup_disconnected', ip: request.ip }, 'backup connection closed early');
      });
      const archive = await call(request, 'backup', request.body.password, request.ip);
      request.log.info({ event: 'backup_created', bytes: archive.byteLength }, 'backup created');
      if (reply.raw.destroyed) return reply;
      reply.raw.once('finish', () =>
        request.log.info({ event: 'backup_sent', ip: request.ip, bytes: archive.byteLength }, 'backup sent'),
      );
      return reply
        .header('Content-Type', 'application/gzip')
        .header('Content-Disposition', `attachment; filename="openflux-panel-backup-${localStamp(new Date())}.tar.gz"`)
        .header('Cache-Control', 'no-store')
        .send(Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength));
    },
  );
}

/** Local time of the device, as the owner sees it on the clock: 20261204-1456. */
function localStamp(now: Date) {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
}
