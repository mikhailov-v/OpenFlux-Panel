import { open, statfs } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { arch, release, cpus } from 'node:os';
import type { DeviceMetrics, DeviceNode, Capacity, ServiceMetric } from '../../shared/metrics.js';
// Bounded reads also work for procfs files whose stat size is zero.
export async function readMetric(path: string) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(65536);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead === buffer.length) throw Error('limit');
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await file.close();
  }
}
const numeric = (s: string | undefined) =>
  s !== undefined && /^\d+(?:\.\d+)?$/.test(s) && Number.isSafeInteger(Math.floor(Number(s))) ? Number(s) : null;
export function cpuSample(text: string) {
  const values = text.split('\n')[0]?.trim().split(/\s+/).slice(1, 9).map(Number);
  if (!text.startsWith('cpu ') || !values || values.length < 8 || values.some((n) => !Number.isFinite(n) || n < 0))
    throw Error('cpu');
  return { total: values.reduce((a, b) => a + b, 0), idle: values[3]! + values[4]! };
}
export function cpuPercent(current: ReturnType<typeof cpuSample>, previous?: ReturnType<typeof cpuSample>) {
  if (!previous) return null;
  const total = current.total - previous.total,
    idle = current.idle - previous.idle;
  return total > 0 && idle >= 0 && idle <= total ? (100 * (total - idle)) / total : null;
}
export function memorySample(text: string) {
  const fields = new Map([...text.matchAll(/^(\w+):\s+(\d+) kB$/gm)].map((m) => [m[1]!, Number(m[2]) * 1024]));
  const capacity = (a: string, b: string): Capacity | null => {
    const total = fields.get(a),
      available = fields.get(b);
    return total !== undefined && available !== undefined && available <= total
      ? { total, available, used: total - available }
      : null;
  };
  return { memory: capacity('MemTotal', 'MemAvailable'), swap: capacity('SwapTotal', 'SwapFree') };
}
export function serviceSamples(text: string) {
  const result = new Map<string, { state: string | null; memory: number | null; cpu: bigint | null }>();
  for (const block of text.trim().split(/\n\s*\n/)) {
    const fields = Object.fromEntries(
      block.split('\n').map((line) => {
        const i = line.indexOf('=');
        return [line.slice(0, i), line.slice(i + 1)];
      }),
    );
    if (!fields.Id) continue;
    result.set(fields.Id, {
      state: fields.ActiveState ?? null,
      memory: fields.MemoryAccounting === 'yes' ? numeric(fields.MemoryCurrent) : null,
      cpu:
        fields.CPUAccounting === 'yes' &&
        /^\d+$/.test(fields.CPUUsageNSec ?? '') &&
        fields.CPUUsageNSec !== '18446744073709551615'
          ? BigInt(fields.CPUUsageNSec!)
          : null,
    });
  }
  return result;
}
const run = promisify(execFile);
async function systemd(units: string[]) {
  const { stdout } = await run(
    'systemctl',
    [
      'show',
      '--no-pager',
      '--property=Id,ActiveState,MemoryCurrent,CPUUsageNSec,MemoryAccounting,CPUAccounting',
      ...units,
    ],
    { timeout: 1500, maxBuffer: 512 * 1024, encoding: 'utf8' },
  );
  return stdout;
}
export interface MetricsSources {
  read: (path: string) => Promise<string>;
  disk: () => Promise<Capacity>;
  services: (units: string[]) => Promise<string>;
  now: () => number;
}
export class Metrics {
  private cache: DeviceMetrics;
  private lastCpu?: ReturnType<typeof cpuSample>;
  private previousServices = new Map<string, { cpu: bigint | null; time: number }>();
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private requested = 0;
  private closed = false;
  private sources: MetricsSources;
  constructor(
    root: string,
    private nodeCatalog: () => DeviceNode[],
    sources: Partial<MetricsSources> = {},
  ) {
    this.sources = {
      read: readMetric,
      disk: async () => {
        const fs = await statfs(root);
        return {
          total: fs.blocks * fs.bsize,
          used: (fs.blocks - fs.bfree) * fs.bsize,
          available: fs.bavail * fs.bsize,
        };
      },
      services: systemd,
      now: Date.now,
      ...sources,
    };
    this.cache = {
      measured_at: null,
      stale: true,
      errors: [],
      system: { name: 'Linux', architecture: arch(), kernel: release(), cpu_count: Math.max(1, cpus().length) },
      uptime_seconds: null,
      cpu_percent: null,
      load_average: null,
      memory: null,
      swap: null,
      disk: null,
      temperature_c: null,
      services: [],
      nodes: null,
    };
  }
  snapshot() {
    this.requested = this.sources.now();
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (this.sources.now() - this.requested < 30000) void this.refresh();
      }, 10000);
      this.timer.unref();
    }
    if (!this.cache.measured_at || this.sources.now() - Date.parse(this.cache.measured_at) > 10000) void this.refresh();
    return {
      ...this.cache,
      stale: !this.cache.measured_at || this.sources.now() - Date.parse(this.cache.measured_at) > 25000,
    };
  }
  refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.collect()
      .catch(() => {
        if (!this.closed) this.cache = { ...this.cache, errors: ['collection'] };
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }
  private async collect() {
    const errors: string[] = [];
    const safe = async <T>(key: string, work: () => Promise<T>): Promise<T | null> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Error('timeout')), 2000);
          }),
        ]);
      } catch {
        errors.push(key);
        return null;
      } finally {
        clearTimeout(timer);
      }
    };
    const catalog = this.nodeCatalog().filter((node) => /^[a-f0-9]{32}$/.test(node.id));
    if (catalog.length > 1000) errors.push('services_limit');
    const nodes = catalog.slice(0, 1000),
      ids = nodes.map((node) => node.id);
    const units = [
      'openflux-panel-v2.service',
      ...ids.slice(0, 1000).map((id) => 'openflux-node-v2@' + id + '.service'),
    ];
    const [cpu, mem, up, load, disk, os, temperature, services] = await Promise.all([
      safe('cpu', async () => cpuSample(await this.sources.read('/proc/stat'))),
      safe('memory', async () => memorySample(await this.sources.read('/proc/meminfo'))),
      safe('uptime', async () => numeric((await this.sources.read('/proc/uptime')).trim().split(/\s+/)[0])),
      safe('load', async () => {
        const v = (await this.sources.read('/proc/loadavg')).trim().split(/\s+/).slice(0, 3).map(Number);
        if (v.length !== 3 || v.some((n) => !Number.isFinite(n) || n < 0)) throw Error();
        return v;
      }),
      safe('disk', this.sources.disk),
      safe('system', async () => {
        const text = await this.sources.read('/etc/os-release');
        return text.match(/^PRETTY_NAME="?([^"\n]+)"?$/m)?.[1]?.slice(0, 120) ?? 'Linux';
      }),
      safe('temperature', async () => {
        for (let i = 0; i < 32; i++) {
          try {
            const base = '/sys/class/thermal/thermal_zone' + i;
            const type = await this.sources.read(base + '/type');
            if (!/cpu|soc|package/i.test(type)) continue;
            const value = Number((await this.sources.read(base + '/temp')).trim()) / 1000;
            if (Number.isFinite(value) && value >= -40 && value <= 150) return value;
          } catch {
            // Unreadable or missing zone: try the next one.
          }
        }
        return null;
      }),
      safe('services', async () => serviceSamples(await this.sources.services(units))),
    ]);
    const now = this.sources.now(),
      nextServices: ServiceMetric[] = [],
      nextPrevious = new Map<string, { cpu: bigint | null; time: number }>();
    for (const [i, unit] of units.entries()) {
      const value = services?.get(unit);
      // Stopped units retain historical CPU counters. Keep their metadata for
      // management, but exclude their rows and CPU baselines from live usage.
      if (i > 0 && (value?.state === 'inactive' || value?.state === 'failed')) continue;
      const previous = this.previousServices.get(unit);
      const cpu = value?.cpu ?? null;
      const percent =
        cpu !== null &&
        previous?.cpu !== null &&
        previous?.cpu !== undefined &&
        now > previous.time &&
        cpu >= previous.cpu
          ? (Number(cpu - previous.cpu) / ((now - previous.time) * 1e6 * this.cache.system.cpu_count)) * 100
          : null;
      nextServices.push({
        node_id: i === 0 ? null : ids[i - 1]!,
        memory_bytes: value?.memory ?? null,
        cpu_percent: percent,
      });
      nextPrevious.set(unit, { cpu, time: now });
    }
    if (mem && (!mem.memory || !mem.swap)) errors.push('memory');
    if (this.closed) return;
    this.cache = {
      measured_at: new Date(now).toISOString(),
      stale: false,
      errors,
      system: { ...this.cache.system, name: os ?? 'Linux' },
      uptime_seconds: up,
      cpu_percent: cpu ? cpuPercent(cpu, this.lastCpu) : null,
      load_average: load,
      memory: mem?.memory ?? null,
      swap: mem?.swap ?? null,
      disk,
      temperature_c: temperature,
      services: nextServices,
      nodes,
    };
    this.lastCpu = cpu ?? undefined;
    this.previousServices = nextPrevious;
  }
  close() {
    this.closed = true;
    clearInterval(this.timer);
  }
}
