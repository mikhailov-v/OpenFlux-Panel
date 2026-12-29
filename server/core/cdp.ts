import { connect, type Socket } from 'node:net';

/** A Chrome DevTools Protocol event: `sessionId` names the page it came from. */
export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/** A command failed in the browser or the connection ended. */
export class CdpError extends Error {}

/** Larger messages end the connection: a screenshot of the sign-in page is well under this. */
const MAX_MESSAGE = 32 * 1024 * 1024;

/**
 * Chrome DevTools Protocol over a stream: messages are JSON, each followed by a NUL byte, as
 * Chromium reads and writes them with --remote-debugging-pipe. Here the stream is the connection
 * to the login browser service (installer/max-browser).
 */
export class Cdp {
  private sequence = 0;
  private pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private chunks: Buffer[] = [];
  private size = 0;
  private ended = false;
  private listeners = new Set<(event: CdpEvent) => void>();
  private closeListeners = new Set<() => void>();

  private constructor(private socket: Socket) {
    socket.on('data', (chunk: Buffer) => this.receive(chunk));
    socket.on('error', () => this.end());
    socket.on('close', () => this.end());
  }

  /** Connects to a Unix socket; rejects after `timeout` ms. */
  static open(path: string, timeout = 10_000): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const socket = connect(path);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new CdpError('Browser connection timed out'));
      }, timeout);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(new Cdp(socket));
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(new CdpError(error.message));
      });
    });
  }

  get closed() {
    return this.ended;
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeout = 15_000,
  ): Promise<Record<string, unknown>> {
    if (this.ended) return Promise.reject(new CdpError('Browser connection closed'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(method + ' timed out'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  }

  on(listener: (event: CdpEvent) => void) {
    this.listeners.add(listener);
  }

  onClose(listener: () => void) {
    this.closeListeners.add(listener);
  }

  /** Closing the connection quits the browser. */
  close() {
    this.socket.end();
    this.socket.destroySoon();
    this.end();
  }

  private receive(chunk: Buffer) {
    let start = 0;
    for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0, start)) {
      this.chunks.push(chunk.subarray(start, end));
      const text = Buffer.concat(this.chunks).toString('utf8');
      this.chunks = [];
      this.size = 0;
      start = end + 1;
      this.message(text);
    }
    if (start < chunk.length) {
      this.chunks.push(chunk.subarray(start));
      this.size += chunk.length - start;
      if (this.size > MAX_MESSAGE) this.socket.destroy();
    }
  }

  private message(text: string) {
    let message: { id?: number; result?: Record<string, unknown>; error?: { message?: string } } & Partial<CdpEvent>;
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      this.socket.destroy();
      return;
    }
    if (typeof message.id === 'number') {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new CdpError(message.error.message ?? 'Browser command failed'));
      else entry.resolve(message.result ?? {});
    } else if (typeof message.method === 'string') {
      const event: CdpEvent = { method: message.method, params: message.params ?? {}, sessionId: message.sessionId };
      for (const listener of this.listeners) listener(event);
    }
  }

  private end() {
    if (this.ended) return;
    this.ended = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new CdpError('Browser connection closed'));
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener();
  }
}
