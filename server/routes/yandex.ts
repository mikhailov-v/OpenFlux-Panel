import type { FastifyRequest } from 'fastify';
import { ApiError } from '../core/errors.js';
import type { PanelApp, RouteContext } from '../http/context.js';
import { accountId, id, object } from '../http/schemas.js';

type Params = { account?: string; id: string };
type Request = FastifyRequest<{ Params: Params }>;
/** The built-in account has no ID in the path. */
const account = (request: Request) => request.params.account ?? 'yandex';

/**
 * Yandex sign-in and results, for the built-in account (/api/yandex)
 * and for any Yandex account (/api/accounts/:account/yandex).
 */
export function yandexRoutes(app: PanelApp, { call }: RouteContext) {
  for (const base of ['/api/yandex', '/api/accounts/:account/yandex']) {
    const fields: Record<string, unknown> = base.includes(':account') ? { account: accountId } : {};
    const params = object(fields),
      item = object({ ...fields, id });

    app.get<{ Params: Params }>(base, { schema: { params } }, async (request) =>
      call(request, 'yandex-status', account(request)),
    );
    app.post<{ Params: Params; Body: { confirm: string } }>(
      base + '/reconcile',
      { schema: { params, body: object({ confirm: accountId }) } },
      async (request) => {
        if (request.body.confirm !== account(request))
          throw new ApiError(400, 'confirmation_required', 'Подтвердите выбранный аккаунт');
        return call(request, 'yandex-recover', account(request));
      },
    );
    app.post<{ Params: Params; Body: { expected_login: string } }>(
      base + '/settings',
      { schema: { params, body: object({ expected_login: { type: 'string', maxLength: 254 } }) } },
      async (request) => call(request, 'yandex-settings', account(request), request.body.expected_login),
    );
    app.post<{ Params: Params }>(base + '/login', { schema: { params, body: object({}) } }, async (request) =>
      call(request, 'yandex-login-start', account(request)),
    );
    app.get<{ Params: Params }>(base + '/login/:id', { schema: { params: item } }, async (request) =>
      call(request, 'yandex-login-status', account(request), request.params.id),
    );
    app.post<{ Params: Params }>(
      base + '/login/:id/cancel',
      { schema: { params: item, body: object({}) } },
      async (request) => call(request, 'yandex-login-cancel', account(request), request.params.id),
    );
    app.post<{ Params: Params }>(
      base + '/login/:id/accept',
      { schema: { params: item, body: object({}) } },
      async (request, reply) =>
        reply.code(202).send(await call(request, 'yandex-login-accept', account(request), request.params.id)),
    );
    app.get<{ Params: Params }>(base + '/results/:id', { schema: { params: item } }, async (request) =>
      call(request, 'yandex-result', account(request), request.params.id),
    );
    app.post<{ Params: Params; Body: { confirm: string } }>(
      base + '/results/:id/acknowledge',
      { schema: { params: item, body: object({ confirm: id }) } },
      async (request) => {
        if (request.body.confirm !== request.params.id)
          throw new ApiError(400, 'confirmation_required', 'Подтвердите проверку результата');
        return call(request, 'yandex-acknowledge', account(request), request.params.id);
      },
    );
  }
}
