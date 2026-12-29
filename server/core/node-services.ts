import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { connect } from 'node:net';
import { ApiError } from './errors.js';
import { rootHelper } from './root-helper.js';
import { bool, num, obj, parseOutside } from './json.js';
const run = promisify(execFile);
export interface ServiceState {
  active: string;
  enabled: boolean;
}
export interface CoreStatus {
  running: boolean;
  connected: boolean;
  bytes_in: number;
  bytes_out: number;
}
export interface NodeServices {
  control(action: 'start' | 'stop' | 'pause' | 'restart', id: string): Promise<void>;
  states(ids: string[]): Promise<Record<string, ServiceState>>;
  health(id: string): Promise<CoreStatus>;
}
// Presentation only: coalesce list/watchdog reads and refresh the previous snapshot
// in the background. Lifecycle checks always call NodeServices.states directly.
export class ListedServiceStates {
  private key = '';
  private generation = 0;
  private value: Record<string, ServiceState> | undefined;
  private updated = 0;
  private pending: Promise<Record<string, ServiceState>> | undefined;
  constructor(
    private services: NodeServices,
    private now = Date.now,
  ) {}
  invalidate() {
    this.generation++;
    this.key = '';
    this.value = undefined;
    this.pending = undefined;
  }
  async read(ids: string[]): Promise<Record<string, ServiceState>> {
    const key = [...ids].sort().join(',');
    if (key !== this.key) {
      this.invalidate();
      this.key = key;
    }
    const age = this.now() - this.updated;
    if (this.value && age < 1000) return this.value;
    if (!this.pending) {
      const generation = this.generation;
      const pending = this.services
        .states(ids)
        .then((value) => {
          if (generation === this.generation) {
            this.value = value;
            this.updated = this.now();
          }
          return value;
        })
        .catch((error) => {
          if (generation === this.generation) this.value = undefined;
          throw error;
        })
        .finally(() => {
          if (generation === this.generation) this.pending = undefined;
        });
      this.pending = pending;
      // A stale reader may return immediately; a background failure still clears
      // the value, so later readers never keep showing the old state as healthy.
      void pending.catch(() => {});
    }
    if (this.value && age < 5000) return this.value;
    return this.pending;
  }
}
const checkId = (id: string) => {
  if (!/^[a-f0-9]{32}$/.test(id)) throw Error('Invalid instance ID');
};
const probes = new Map<string, Promise<CoreStatus>>();
export const nodeServices: NodeServices = {
  async control(action, id) {
    checkId(id);
    await rootHelper(['node', action, id], { timeout: 60000, limit: 16384 });
  },
  async states(ids) {
    ids.forEach(checkId);
    if (!ids.length) return {};
    const result: Record<string, ServiceState> = {};
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      const { stdout } = await run(
        'systemctl',
        [
          'show',
          '--no-pager',
          '--property=Id,LoadState,ActiveState,UnitFileState',
          ...batch.map((id) => `openflux-node@${id}.service`),
        ],
        { timeout: 10000, maxBuffer: 256 * 1024 },
      );
      for (const block of stdout.trim().split(/\n\s*\n/)) {
        const fields = Object.fromEntries(
          block.split('\n').map((line) => {
            const i = line.indexOf('=');
            return [line.slice(0, i), line.slice(i + 1)];
          }),
        );
        const id = fields.Id?.match(/^openflux-node@([a-f0-9]{32})\.service$/)?.[1];
        if (!id || !batch.includes(id)) continue;
        if (!['active', 'inactive', 'failed', 'activating', 'deactivating'].includes(fields.ActiveState ?? ''))
          throw Error('Unknown instance state');
        result[id] = {
          active: fields.ActiveState!,
          enabled: ['enabled', 'enabled-runtime'].includes(fields.UnitFileState ?? ''),
        };
      }
      if (batch.some((id) => !result[id])) throw Error('Cannot determine instance state');
    }
    return result;
  },
  health(id) {
    checkId(id);
    const current = probes.get(id);
    if (current) return current;
    const pending = readCoreStatus(`/run/openflux-node/${id}/ipc.sock`).finally(() => probes.delete(id));
    probes.set(id, pending);
    return pending;
  },
};
export function readCoreStatus(path: string, timeout = 2000): Promise<CoreStatus> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0),
      done = false;
    const socket = connect(path);
    const finish = (status?: CoreStatus) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (status) resolve(status);
      else reject(Error('Core status unavailable'));
    };
    const timer = setTimeout(() => finish(), timeout);
    socket.on('error', () => finish());
    socket.on('end', () => finish());
    socket.on('data', (chunk) => {
      // No encoding is set, so chunks are buffers; the types also allow strings.
      buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      if (buffer.length > 1024 * 1024 + 4) {
        finish();
        return;
      }
      while (buffer.length >= 5) {
        const length = buffer.readUInt32BE(0);
        if (length < 1 || length > 1024 * 1024) {
          finish();
          return;
        }
        if (buffer.length < length + 4) return;
        const type = buffer[4],
          payload = buffer.subarray(5, length + 4);
        buffer = buffer.subarray(length + 4);
        if (type !== 3) continue;
        try {
          const value = obj(parseOutside(payload.toString()));
          const running = bool(value.running),
            connected = bool(value.connected),
            bytesIn = num(value.bytes_in),
            bytesOut = num(value.bytes_out);
          const counter = (v: number | undefined): v is number => Number.isSafeInteger(v) && v! >= 0;
          if (running === undefined || connected === undefined || !counter(bytesIn) || !counter(bytesOut))
            throw Error();
          finish({ running, connected, bytes_in: bytesIn, bytes_out: bytesOut });
        } catch {
          finish();
        }
        return;
      }
    });
  });
}
export function runWithInput(file: string, args: string[], input: string, timeout = 15000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let output = Buffer.alloc(0),
      failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      child.kill('SIGKILL');
      reject(new ApiError(500, 'profile_failed', 'Не удалось подготовить профиль'));
    };
    const timer = setTimeout(fail, timeout);
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('data', (chunk) => {
      output = Buffer.concat([output, chunk]);
      if (output.length > 512 * 1024) fail();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) fail();
      else if (!failed) resolve(output.toString());
    });
    child.stdin.end(input);
  });
}
