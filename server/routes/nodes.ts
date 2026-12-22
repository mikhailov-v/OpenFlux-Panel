import { ApiError } from '../core/errors.js';
import type { PanelApp, RouteContext } from '../http/context.js';
import { id, object } from '../http/schemas.js';

type NodeParams = { Params: { id: string } };
const params = { params: object({ id }) };

/** Node list, details, journals, client profile and the watchdog switch. Changes go through /api/jobs. */
export function nodeRoutes(app: PanelApp, { call }: RouteContext) {
  app.get<{ Querystring: Record<string, unknown> }>('/api/nodes', async (request) =>
    Object.keys(request.query).length ? call(request, 'nodes-table', request.query) : call(request, 'nodes'),
  );
  app.get('/api/nodes/deleted', async (request) => call(request, 'nodes', true));
  app.get('/api/adapters', async (request) => call(request, 'adapters'));
  app.get<NodeParams>('/api/nodes/:id', { schema: params }, async (request) =>
    call(request, 'node', request.params.id),
  );
  app.get<NodeParams>('/api/nodes/:id/log', { schema: params }, async (request) =>
    call(request, 'node-log', request.params.id),
  );
  app.get<NodeParams & { Querystring: Record<string, unknown> }>(
    '/api/nodes/:id/events',
    { schema: params },
    async (request) => call(request, 'node-events', request.params.id, request.query),
  );
  app.post<NodeParams>('/api/nodes/:id/share', { schema: { ...params, body: object({}) } }, async (request) =>
    call(request, 'node-share', request.params.id),
  );
  app.post<NodeParams & { Body: { confirm: string } }>(
    '/api/nodes/:id/reconcile',
    { schema: { ...params, body: object({ confirm: id }) } },
    async (request) => {
      if (request.body.confirm !== request.params.id)
        throw new ApiError(400, 'confirmation_required', 'Подтвердите выбранную ноду');
      return call(request, 'node-reconcile', request.params.id);
    },
  );
  app.get('/api/watchdog', async (request) => call(request, 'watchdog-status'));
  app.post<{ Body: { enabled: boolean } }>(
    '/api/watchdog',
    { schema: { body: object({ enabled: { type: 'boolean' } }) } },
    async (request) => call(request, 'watchdog-settings', request.body.enabled),
  );
}
