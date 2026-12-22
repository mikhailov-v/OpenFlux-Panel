import { parentPort, workerData } from 'node:worker_threads';
import { createPanel } from './core/panel.js';
import { createApi } from './core/api.js';
import { ApiError, toPublicError } from './core/errors.js';
import { EngineError } from './core/engine.js';
import { log } from './core/log.js';
import type { WorkerReply, WorkerRequest } from './backend.js';

// The worker owns SQLite, password checks and jobs; the HTTP process only talks to it through messages.
const port = parentPort!;
const panel = await createPanel((workerData as { installation: string }).installation);
const api = createApi(panel);
let closing = false;

async function dispatch(request: WorkerRequest): Promise<unknown> {
  if (request.method === 'close') {
    closing = true;
    await panel.close();
    return null;
  }
  if (request.method === 'ping') return null;
  if (closing) throw new ApiError(503, 'closing', 'Панель перезапускается');
  if (request.method === 'session') return api.public.session(request.token);
  if (request.method === 'login') {
    const [password, ip] = request.args as [string, string];
    return api.public.login(password, ip, request.token);
  }
  const owner = panel.auth.owner(request.token);
  if (!owner) throw new ApiError(401, 'login_required', 'Нужно войти');
  // Only the API's own methods: a name like `constructor` must not reach the prototype.
  if (!Object.hasOwn(api.owner, request.method)) throw new ApiError(404, 'not_found', 'Действие не найдено');
  const method = api.owner[request.method] as (owner: string, ...args: unknown[]) => unknown;
  return method(owner, ...request.args);
}

async function handle(request: WorkerRequest) {
  let reply: WorkerReply;
  try {
    reply = { id: request.id, value: await dispatch(request) };
  } catch (error) {
    const safe = publicError(error, request.method);
    reply = { id: request.id, error: { status: safe.status, code: safe.code, message: safe.message } };
  }
  port.postMessage(reply);
  if (request.method === 'close') port.close();
}

/** Converts a failure for the client; causes other than API errors go to the journal only. */
function publicError(error: unknown, method: string): ApiError {
  const safe = toPublicError(error);
  if (safe.status >= 500) log.error({ err: error, method }, 'worker call failed');
  else if (error instanceof EngineError) log.warn({ err: error, method }, 'engine check failed');
  return safe;
}

// handle() reports every failure back to the caller, so the promise never rejects.
port.on('message', (request: WorkerRequest) => void handle(request));
port.postMessage({ ready: true });
