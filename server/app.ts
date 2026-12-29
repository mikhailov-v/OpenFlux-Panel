import Fastify, { LogController } from 'fastify';
import staticFiles from '@fastify/static';
import { Backend } from './backend.js';
import { acquirePanelLock } from './core/process-lock.js';
import { log } from './core/log.js';
import type { RouteContext } from './http/context.js';
import { useErrorHandler, useSecurity } from './http/security.js';
import { authRoutes } from './routes/auth.js';
import { nodeRoutes } from './routes/nodes.js';
import { accountRoutes } from './routes/accounts.js';
import { yandexRoutes } from './routes/yandex.js';
import { systemRoutes } from './routes/system.js';

export interface AppOptions {
  /** Installation root with data/, runtime/ and app/. */
  installation: string;
  /** Built web app to serve; without it only the API is served (tests, development). */
  staticRoot?: string;
  /** Exact origin the panel is opened at, e.g. http://192.168.0.10:8080. Default: loopback only. */
  origin?: string;
  onBackendFailure?: () => void;
}

/** The HTTP process: security checks and routes; all state and work live in the backend worker. */
export async function buildApp(options: AppOptions) {
  const origin = options.origin ? new URL(options.origin) : undefined;
  if (origin && (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== options.origin))
    throw new Error('Specify an exact panel origin without path');
  const release = acquirePanelLock(options.installation);
  const backend = new Backend(options.installation, options.onBackendFailure);
  try {
    await backend.ready;
  } catch (error) {
    await backend.close();
    release();
    throw error;
  }
  const app = Fastify({
    loggerInstance: log,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
    requestTimeout: 15000,
    // Request intake remains bounded independently. A completed request can wait up to
    // 120 seconds for the storage worker before we return a timeout to the caller.
    connectionTimeout: 130_000,
    trustProxy: false,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  app.addHook('onClose', async () => {
    await backend.close();
    release();
  });
  useErrorHandler(app);
  useSecurity(app, backend, origin);

  const context: RouteContext = {
    backend,
    secure: origin?.protocol === 'https:',
    call: (request, method, ...args) => backend.call(method, request.sessionToken, ...args),
  };
  for (const routes of [systemRoutes, authRoutes, nodeRoutes, accountRoutes, yandexRoutes]) routes(app, context);

  if (options.staticRoot) await app.register(staticFiles, { root: options.staticRoot, preCompressed: true });
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0]!;
    // History URLs use the application shell; API and missing assets keep JSON 404s.
    if (
      options.staticRoot &&
      ['GET', 'HEAD'].includes(request.method) &&
      !/^\/api(?:\/|$)/.test(path) &&
      !path.startsWith('/assets/') &&
      !path.split('/').pop()?.includes('.') &&
      request.headers.accept?.includes('text/html')
    )
      return reply.sendFile('index.html', { cacheControl: false });
    return reply.code(404).send({ error: 'Адрес не найден', code: 'not_found' });
  });
  return app;
}
