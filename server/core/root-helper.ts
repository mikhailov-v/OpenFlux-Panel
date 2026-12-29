import { connect } from 'node:net';

/**
 * The panel runs as an unprivileged system user. The few actions that need root (starting,
 * stopping and reading the journal of a node's service, preparing L3) go to a root helper
 * that systemd starts for each connection on a socket only the panel's group can open
 * (`installer/root-helper`). A request is one fixed command; the helper validates it again.
 */
export type HelperCommand =
  | ['node', 'start' | 'stop' | 'pause' | 'restart' | 'logs', string]
  | ['l3', 'status' | 'prepare']
  | ['panel', 'update', string];

export const HELPER_SOCKET = '/run/openflux-panel/helper.sock';

/** The helper refused the command or the command failed; `status` is its exit status. */
export class HelperError extends Error {
  constructor(readonly status: number | undefined) {
    super(status === undefined ? 'Root helper is unavailable' : `Root helper command failed with status ${status}`);
    this.name = 'HelperError';
  }
}

export interface HelperOptions {
  timeout: number;
  /** Most bytes of output accepted; a longer answer is an error. */
  limit: number;
  socket?: string;
}

/**
 * Sends one command and returns its standard output. The answer is `ok\n<output>` or
 * `fail <status>\n`; a closed connection without either is an unavailable helper.
 */
export function rootHelper(command: HelperCommand, options: HelperOptions): Promise<string> {
  if (command[0] === 'panel' && !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(command[2])) throw Error('Invalid panel version');
  if (command[0] === 'node' && !/^[a-f0-9]{32}$/.test(command[2])) throw Error('Invalid instance ID');
  return new Promise((resolve, reject) => {
    const socket = connect(options.socket ?? HELPER_SOCKET);
    const chunks: Buffer[] = [];
    let size = 0;
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(options.timeout, () => fail(new HelperError(undefined)));
    socket.on('error', () => fail(new HelperError(undefined)));
    socket.on('connect', () => socket.end(command.join(' ') + '\n'));
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > options.limit + 64) return fail(new HelperError(undefined));
      chunks.push(chunk);
    });
    socket.on('end', () => {
      const answer = Buffer.concat(chunks).toString('utf8');
      const newline = answer.indexOf('\n');
      const head = newline < 0 ? answer : answer.slice(0, newline);
      if (head === 'ok') return resolve(answer.slice(newline + 1));
      const status = /^fail (\d{1,3})$/.exec(head);
      reject(new HelperError(status ? Number(status[1]) : undefined));
    });
  });
}
