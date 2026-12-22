import type { FastifyInstance, FastifyRequest, RawServerDefault } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import type { Backend } from '../backend.js';
import type { MethodResult, OwnerArgs, OwnerMethod, PanelApi } from '../core/api.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Session token from the cookie, read once per request by the security hook. */
    sessionToken: string | undefined;
  }
}

/** The Fastify instance of the panel, with its pino logger. */
export type PanelApp = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, Logger>;

/** What route modules need from the app: the worker and how cookies are issued. */
export interface RouteContext {
  backend: Backend;
  /** The panel is served over HTTPS, so cookies get the Secure flag. */
  secure: boolean;
  /** Calls a worker method as the session of this request. */
  call: <M extends OwnerMethod>(
    request: FastifyRequest,
    method: M,
    ...args: OwnerArgs<M>
  ) => Promise<MethodResult<PanelApi['owner'][M]>>;
}
