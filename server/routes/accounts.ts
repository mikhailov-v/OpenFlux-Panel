import { ApiError } from '../core/errors.js';
import type { PanelApp, RouteContext } from '../http/context.js';
import type { AccountProvider } from '../../shared/models.js';
import type { MaxProfile } from '../core/account-profiles.js';
import type { MailruCredentials } from '../core/mailru-web.js';
import type { WebAction } from '../core/web-login.js';
import { accountId, cookies, id, nodeName, object, password } from '../http/schemas.js';

type AccountParams = { Params: { account: string } };
type ResultParams = { Params: { account: string; job: string } };
const params = { params: object({ account: accountId }) };

/** Accounts of every provider; the Yandex login flow is in yandex.ts. */
export function accountRoutes(app: PanelApp, { call }: RouteContext) {
  app.get<{ Querystring: Record<string, unknown> }>('/api/accounts', async (request) =>
    call(request, 'accounts', request.query),
  );
  app.post<{ Body: { provider: AccountProvider; name: string } }>(
    '/api/accounts',
    { schema: { body: object({ provider: { enum: ['yandex', 'max', 'mailru', 'cups'] }, name: nodeName }) } },
    async (request, reply) => reply.code(201).send(await call(request, 'account-create', request.body)),
  );
  app.patch<AccountParams & { Body: { name: string } }>(
    '/api/accounts/:account',
    { schema: { ...params, body: object({ name: nodeName }) } },
    async (request) => call(request, 'account-rename', request.params.account, request.body.name),
  );
  app.post<AccountParams & { Body: { confirm: string; local_only?: boolean } }>(
    '/api/accounts/:account/logout',
    { schema: { ...params, body: object({ confirm: accountId, local_only: { type: 'boolean' } }, ['confirm']) } },
    async (request) => {
      if (request.body.confirm !== request.params.account)
        throw new ApiError(400, 'confirmation_required', 'Подтвердите выход из выбранного аккаунта');
      return call(request, 'account-logout', request.params.account, request.body.local_only === true);
    },
  );
  app.delete<AccountParams & { Body: { confirm: string } }>(
    '/api/accounts/:account',
    { schema: { ...params, body: object({ confirm: accountId }) } },
    async (request) => {
      if (request.body.confirm !== request.params.account)
        throw new ApiError(400, 'confirmation_required', 'Подтвердите удаление выбранного аккаунта');
      return call(request, 'account-delete', request.params.account);
    },
  );

  for (const provider of ['mailru', 'cups'] as const)
    app.get<ResultParams>(
      `/api/accounts/:account/${provider}/results/:job`,
      { schema: { params: object({ account: id, job: id }) } },
      async (request) => call(request, `${provider}-result`, request.params.account, request.params.job),
    );
  app.put<AccountParams & { Body: { email: string; password: string } }>(
    '/api/accounts/:account/cups',
    {
      schema: {
        params: object({ account: id }),
        body: object({ email: { type: 'string', format: 'email', maxLength: 254 }, password }),
      },
    },
    async (request) => call(request, 'cups-login', request.params.account, request.body.email, request.body.password),
  );
  app.put<AccountParams & { Body: { cookies: string } }>(
    '/api/accounts/:account/mailru',
    { schema: { ...params, body: object({ cookies }) } },
    async (request) => call(request, 'account-mailru', request.params.account, request.body.cookies),
  );
  app.put<AccountParams & { Body: MaxProfile }>(
    '/api/accounts/:account/max',
    {
      schema: {
        ...params,
        body: object(
          {
            token: { type: 'string', pattern: '^[A-Za-z0-9_-]{100,4000}$' },
            viewer_id: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
          },
          ['token'],
        ),
      },
    },
    async (request) => call(request, 'account-max', request.params.account, request.body),
  );
  app.post<AccountParams & { Body: { phone: string } }>(
    '/api/accounts/:account/max/login/start',
    { schema: { ...params, body: object({ phone: { type: 'string', minLength: 10, maxLength: 30 } }) } },
    async (request) => call(request, 'max-login-start', request.params.account, request.body.phone),
  );
  app.post<AccountParams & { Body: { attempt: string; code: string } }>(
    '/api/accounts/:account/max/login/confirm',
    {
      schema: {
        ...params,
        body: object({ attempt: { type: 'string', format: 'uuid' }, code: { type: 'string', pattern: '^\\d{4,8}$' } }),
      },
    },
    async (request) =>
      call(request, 'max-login-confirm', request.params.account, request.body.attempt, request.body.code),
  );

  app.post<AccountParams & { Body: { phone: string } }>(
    '/api/accounts/:account/max/web/start',
    { schema: { ...params, body: object({ phone: { type: 'string', minLength: 10, maxLength: 30 } }) } },
    async (request) => call(request, 'max-web-start', request.params.account, request.body.phone),
  );
  app.post<AccountParams & { Body: { credentials?: MailruCredentials } }>(
    '/api/accounts/:account/mailru/web/start',
    {
      schema: {
        params: object({ account: id }),
        body: object(
          { credentials: object({ email: { type: 'string', format: 'email', maxLength: 254 }, password }) },
          [],
        ),
      },
    },
    async (request) => call(request, 'mailru-web-start', request.params.account, request.body.credentials),
  );
  for (const provider of ['max', 'mailru'] as const) {
    app.post<AccountParams & { Body: { attempt: string } }>(
      `/api/accounts/:account/${provider}/web/frame`,
      { schema: { ...params, body: object({ attempt: { type: 'string', format: 'uuid' } }) } },
      async (request) => call(request, 'web-frame', provider, request.params.account, request.body.attempt),
    );
    app.post<AccountParams & { Body: { attempt: string; action: WebAction } }>(
      `/api/accounts/:account/${provider}/web/input`,
      {
        schema: {
          ...params,
          body: object({
            attempt: { type: 'string', format: 'uuid' },
            action: object(
              {
                kind: { enum: ['click', 'drag', 'scroll', 'key', 'text'] },
                x: { type: 'integer', minimum: 0, maximum: 760 },
                y: { type: 'integer', minimum: 0, maximum: 750 },
                to_x: { type: 'integer', minimum: 0, maximum: 760 },
                to_y: { type: 'integer', minimum: 0, maximum: 750 },
                delta_y: { type: 'number', minimum: -1500, maximum: 1500 },
                value: { type: 'string', maxLength: 100 },
              },
              ['kind'],
            ),
          }),
        },
      },
      async (request) =>
        call(request, 'web-input', provider, request.params.account, request.body.attempt, request.body.action),
    );
    app.post<AccountParams & { Body: { attempt: string } }>(
      `/api/accounts/:account/${provider}/web/cancel`,
      { schema: { ...params, body: object({ attempt: { type: 'string', format: 'uuid' } }) } },
      async (request) => call(request, 'web-cancel', provider, request.params.account, request.body.attempt),
    );
  }
}
