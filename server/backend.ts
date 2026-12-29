import { Worker } from 'node:worker_threads';
import { ApiError } from './core/errors.js';
import { log } from './core/log.js';
import type { MethodResult, OwnerArgs, OwnerMethod, PanelApi } from './core/api.js';

/** A message to the worker. `token` is the session cookie; the worker resolves it to the owner. */
export interface WorkerRequest {
  id: number;
  method: OwnerMethod | 'session' | 'login' | 'close' | 'ping';
  token?: string;
  args: unknown[];
}
export type WorkerReply =
  | { id: number; value: unknown; error?: undefined }
  | { id: number; error: { status: number; code: string; message: string } };

const MAX_PENDING = 128;
const PING_ID = 0;
// This bounds waiting for the reply, not the execution of a queued job.
const REPLY_TIMEOUT = 60_000;

/**
 * How often the worker is asked whether it is alive, and how long it may take to answer. A worker
 * whose event loop is stuck answers nothing, while every request waits for it; the panel then fails
 * as if the worker had exited and systemd restarts it. Long calls do not count: they wait on I/O
 * and the worker keeps answering meanwhile.
 */
export interface Liveness {
  interval: number;
  timeout: number;
}
const LIVENESS: Liveness = { interval: 15_000, timeout: 60_000 };

/** The HTTP side of the worker: typed calls over postMessage, failures as ApiError. */
export class Backend {
  private worker: Worker;
  private sequence = 0;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private pingSent?: number;
  private readonly replyTimeout: number;
  private failed = false;
  private closing = false;
  private liveness?: NodeJS.Timeout;
  readonly ready: Promise<void>;
  get healthy() {
    return !this.failed && this.pending.size < MAX_PENDING;
  }
  constructor(
    installation: string,
    private onFailure?: () => void,
    /** Tests replace the worker and shorten the liveness check. */
    options: { liveness?: Liveness; worker?: URL; replyTimeout?: number } = {},
  ) {
    const liveness = options.liveness ?? LIVENESS;
    this.replyTimeout = options.replyTimeout ?? REPLY_TIMEOUT;
    this.worker = new Worker(options.worker ?? new URL('./backend-worker.js', import.meta.url), {
      workerData: { installation },
    });
    this.ready = new Promise((resolve, reject) => {
      this.worker.on('error', () => this.fail(reject));
      this.worker.on('exit', () => this.fail(reject));
      this.worker.on('message', (message: WorkerReply | { ready: true }) => {
        if ('ready' in message) {
          resolve();
          this.watch(liveness);
          return;
        }
        if (message.id === PING_ID) {
          if (!message.error) this.pingSent = undefined;
          return;
        }
        const entry = this.pending.get(message.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(message.id);
        if (message.error) entry.reject(new ApiError(message.error.status, message.error.code, message.error.message));
        else entry.resolve(message.value);
      });
    });
  }
  private fail(rejectReady?: (error: Error) => void) {
    if (this.failed) return;
    this.failed = true;
    clearInterval(this.liveness);
    const error = new ApiError(503, 'backend_unavailable', 'Хранилище панели недоступно');
    rejectReady?.(error);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    if (!this.closing) this.onFailure?.();
  }
  private watch({ interval, timeout }: Liveness) {
    this.liveness = setInterval(() => {
      if (this.pingSent === undefined) {
        this.pingSent = performance.now();
        this.worker.postMessage({ id: PING_ID, method: 'ping', args: [] } satisfies WorkerRequest);
      } else if (performance.now() - this.pingSent >= timeout) {
        log.fatal({ waited: performance.now() - this.pingSent }, 'Panel storage worker does not answer');
        void this.worker.terminate();
        this.fail();
      }
    }, interval);
    this.liveness.unref();
  }
  private send<T>(method: WorkerRequest['method'], token: string | undefined, args: unknown[]): Promise<T> {
    if (this.failed || (method !== 'close' && this.pending.size >= MAX_PENDING))
      return Promise.reject(new ApiError(503, 'backend_busy', 'Панель занята, повторите запрос позже'));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      // Posting may throw synchronously. Only reserve a slot after the message is accepted.
      this.worker.postMessage({ id, method, token, args } satisfies WorkerRequest);
      // Backup includes password verification and a tar process with its own 60 s timeout.
      const timeout = method === 'backup' ? this.replyTimeout * 2 : this.replyTimeout;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        log.warn({ method, timeout }, 'Panel storage reply timed out');
        reject(new ApiError(504, 'backend_timeout', 'Панель не дождалась ответа. Проверьте результат операции.'));
      }, timeout);
      timer.unref();
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
    });
  }
  /** Calls a method as the owner of the session `token`; 401 when the session is not valid. */
  call<M extends OwnerMethod>(
    method: M,
    token: string | undefined,
    ...args: OwnerArgs<M>
  ): Promise<MethodResult<PanelApi['owner'][M]>> {
    return this.send(method, token, args);
  }
  session(token: string | undefined): Promise<MethodResult<PanelApi['public']['session']>> {
    return this.send('session', token, []);
  }
  login(password: string, ip: string, previousToken: string | undefined) {
    return this.send<MethodResult<PanelApi['public']['login']>>('login', previousToken, [password, ip]);
  }
  async close() {
    this.closing = true;
    clearInterval(this.liveness);
    const timeout = setTimeout(() => {
      void this.worker.terminate();
    }, 15000);
    timeout.unref();
    try {
      if (!this.failed) await this.send('close', undefined, []);
    } catch {
      /* failed worker is already unusable */
    } finally {
      clearTimeout(timeout);
      await this.worker.terminate();
    }
  }
}
