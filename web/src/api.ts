/**
 * The one place the web app talks to the panel API.
 *
 * Writes carry the headers the server requires (`X-Panel`, the session's CSRF token and,
 * for jobs, an `Idempotency-Key`). A 401 ends the session once, for every caller, and a
 * rejected request becomes an {@link ApiError} with the server's Russian message and code.
 */

/** A request the panel answered with an error status. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** Machine-readable reason, such as `invalid_password` or `jobs_running`. */
    readonly code: string | undefined,
    /** The server's text for the user; empty when it gave none. */
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Milliseconds before the request is abandoned with a `TimeoutError`. */
  timeout?: number;
  /** Idempotency-Key of a job: repeating a request with the same key returns the same job. */
  key?: string;
}

type WriteMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiClient {
  get<T>(path: string, options?: RequestOptions): Promise<T>;
  post<T>(path: string, body: unknown, options?: RequestOptions): Promise<T>;
  send<T>(method: WriteMethod, path: string, body: unknown, options?: RequestOptions): Promise<T>;
  /** A write whose successful answer is not JSON, such as the backup archive. */
  raw(method: WriteMethod, path: string, body: unknown, options?: RequestOptions): Promise<Response>;
}

export interface SessionLink {
  /** CSRF token of the current session, if there is one. */
  csrf(): string | undefined;
  /** Called on 401 while the session that sent the request is still the current one. */
  ended(): void;
}

export function createApiClient(session: SessionLink, request: typeof fetch = (...args) => fetch(...args)): ApiClient {
  async function call(method: 'GET' | WriteMethod, path: string, body: unknown, options: RequestOptions = {}) {
    const csrf = session.csrf();
    const signals = [options.signal, options.timeout ? AbortSignal.timeout(options.timeout) : undefined].filter(
      (signal) => signal !== undefined,
    );
    const headers: Record<string, string> = {};
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      headers['X-Panel'] = '1';
      if (csrf) headers['X-CSRF-Token'] = csrf;
      if (options.key) headers['Idempotency-Key'] = options.key;
    }
    const response = await request(path, {
      method,
      headers,
      signal: signals.length ? AbortSignal.any(signals) : undefined,
      ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
    });
    if (response.ok) return response;
    // An answer to a request of an earlier session must not end the one that replaced it.
    if (response.status === 401 && session.csrf() === csrf) session.ended();
    const reason = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
    throw new ApiError(
      response.status,
      typeof reason.code === 'string' ? reason.code : undefined,
      typeof reason.error === 'string' ? reason.error : '',
    );
  }
  const json = async <T>(response: Response) => (await response.json()) as T;
  return {
    get: async (path, options) => json(await call('GET', path, undefined, options)),
    post: async (path, body, options) => json(await call('POST', path, body, options)),
    send: async (method, path, body, options) => json(await call(method, path, body, options)),
    raw: (method, path, body, options) => call(method, path, body, options),
  };
}

/** The request was cancelled on purpose, or the session ended: the user needs no message. */
export function isQuiet(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof ApiError && error.status === 401)
  );
}

/**
 * Text for a failed request: the server's own message when it rejected the request,
 * `fallback` when it rejected it without one, and `offline` when there was no answer.
 */
export function errorText(error: unknown, fallback: string, offline = 'Нет ответа панели. Повторите попытку.'): string {
  if (error instanceof ApiError) return error.message || fallback;
  return offline;
}
