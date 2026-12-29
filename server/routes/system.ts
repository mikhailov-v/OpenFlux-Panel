import { ApiError } from '../core/errors.js';
import type { PanelApp, RouteContext } from '../http/context.js';
import { id, jobSchema, object } from '../http/schemas.js';
import type { JobInput } from '../../shared/models.js';

/** Health, device state, engines and jobs: every change to nodes, accounts or the device is a job. */
export function systemRoutes(app: PanelApp, { call, backend }: RouteContext) {
  app.get('/api/health', async (_request, reply) =>
    reply
      .code(backend.healthy ? 200 : 503)
      .send({ status: backend.healthy ? 'ok' : 'unavailable', mode: 'authenticated', pid: process.pid }),
  );
  app.get('/api/metrics', async (request) => call(request, 'metrics'));
  app.get('/api/setup', async (request) => call(request, 'setup'));
  app.post('/api/engines/experimental/check', async (request) => call(request, 'experimental-check'));
  app.get('/api/engines', async (request) => call(request, 'engines'));
  app.get('/api/panel/updates', async (request) => call(request, 'panel-updates'));
  app.post<{ Body: { enabled: boolean } }>(
    '/api/panel/updates',
    { schema: { body: object({ enabled: { type: 'boolean' } }) } },
    async (request) => call(request, 'panel-update-settings', request.body.enabled),
  );
  app.post('/api/panel/updates/check', async (request) => call(request, 'panel-update-check'));

  app.get<{ Querystring: Record<string, unknown> }>('/api/jobs', async (request) =>
    call(request, 'jobs', request.query),
  );
  app.get<{ Params: { id: string } }>('/api/jobs/:id', { schema: { params: object({ id }) } }, async (request) =>
    call(request, 'job', request.params.id),
  );
  app.post<{ Body: JobInput }>('/api/jobs', { schema: { body: jobSchema } }, async (request, reply) => {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(key))
      throw new ApiError(400, 'invalid_idempotency_key', 'Нужен ключ повторного запроса');
    if (request.body.kind === 'node.rename' && !request.body.name.trim())
      throw new ApiError(400, 'invalid_request', 'Укажите имя ноды');
    const job = await call(request, 'enqueue', key, request.body);
    request.log.info(
      {
        event: 'job_submitted',
        job: job.id,
        kind: request.body.kind,
        node: 'node_id' in request.body ? request.body.node_id : undefined,
      },
      'job submitted',
    );
    return reply.code(202).send(job);
  });
}
