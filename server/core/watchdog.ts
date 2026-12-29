import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { Registry, rejectSymlinks } from './registry.js';
import { Jobs, type StoredJob, type JobHandler } from './jobs.js';
import { Nodes } from './nodes.js';
import { YandexAccount } from './yandex/account.js';
import { nodeServices, type NodeServices } from './node-services.js';
import { atomicWrite, currentRevision, identifier, privateRead, verifyRevision } from './node-files.js';
import type { ManagedNode, NodeCheck, NodeCheckStatus } from '../../shared/models.js';
import { exists, one } from './sql.js';
import { errorKind, log } from './log.js';
import { parseOwn } from './json.js';
const run = promisify(execFile),
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const WATCHDOG_OWNER = '@watchdog';
/**
 * Probe outcome. `blocked`: the checking client itself was stopped by the service (Yandex
 * SmartCaptcha) before reaching the node, so the check says nothing about the node and a
 * restart could not help.
 */
export type ProbeResult = 'ok' | 'failed' | 'blocked';
const BLOCKED = /captcha required|SmartCaptcha/i;
interface State {
  checked_at: number;
  next_at: number;
  failures: number;
  status: Exclude<NodeCheckStatus, 'disabled'>;
  restarts: number;
  bytes_out?: number;
  sample_at?: number;
}
interface Data {
  enabled: boolean;
  last_refresh: number;
  account_refresh?: Record<string, number>;
  nodes: Record<string, State>;
}
export class Watchdog {
  private path: string;
  private data: Data;
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private abort = new AbortController();
  constructor(
    private registry: Registry,
    private jobs: Jobs,
    private nodes: Nodes,
    private accounts: () => YandexAccount[],
    private services: NodeServices = nodeServices,
    private probe = (node: ManagedNode): Promise<ProbeResult> => probeTunnel(registry, node, this.abort.signal),
    private internet = async () => {
      try {
        for (const url of ['https://yandex.ru/', 'https://example.com/']) {
          const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
          await r.body?.cancel();
          if (!r.ok) return false;
        }
        return true;
      } catch {
        return false;
      }
    },
    private now = Date.now,
    private sampleDelay = () => sleep(2000),
  ) {
    const directory = join(registry.layout.data, 'watchdog');
    rejectSymlinks(directory);
    mkdirSync(directory, { mode: 0o700, recursive: true });
    this.path = join(directory, 'state.json');
    this.data = existsSync(this.path)
      ? parseOwn<Data>(privateRead(this.path, 1024 * 1024).toString())
      : { enabled: true, last_refresh: 0, nodes: {} };
    this.data.account_refresh ??= { yandex: this.data.last_refresh };
    // A panel restart kills its probe children through the service cgroup. They are never resumed.
    const probes = join(directory, 'probes');
    rejectSymlinks(probes);
    mkdirSync(probes, { mode: 0o700, recursive: true });
    for (const name of readdirSync(probes))
      if (/^[a-f0-9]{32}$/.test(name)) rmSync(join(probes, name), { recursive: true, force: true });
  }
  private save() {
    atomicWrite(this.path, JSON.stringify(this.data));
  }
  status() {
    return structuredClone(this.data);
  }
  /** Adds the latest check result to every node the watchdog monitors. */
  annotate(nodes: ManagedNode[]): ManagedNode[] {
    return nodes.map((node) => {
      if (node.lifecycle !== 'ready' || node.desired_state !== 'running') return node;
      const state = this.data.nodes[node.id];
      const time = (ms: number | undefined) => (ms ? new Date(ms).toISOString() : null);
      const check: NodeCheck = {
        status: this.data.enabled ? (state?.status ?? 'pending') : 'disabled',
        checked_at: time(state?.checked_at),
        next_at: this.data.enabled ? time(state?.next_at) : null,
        failures: state?.failures ?? 0,
        restarts: state?.restarts ?? 0,
      };
      return { ...node, check };
    });
  }
  configure(enabled: boolean) {
    this.data.enabled = enabled;
    this.save();
    return this.status();
  }
  start(wake: () => void) {
    this.timer = setInterval(() => {
      void this.tick()
        .then(wake)
        .catch((error) => log.error({ err: error }, 'watchdog tick failed'));
    }, 60000);
    this.timer.unref();
  }
  close() {
    clearInterval(this.timer);
    this.abort.abort();
  }
  async tick() {
    if (this.ticking || !this.data.enabled || this.abort.signal.aborted) return;
    this.ticking = true;
    try {
      const all = await this.nodes.list();
      if (
        this.registry.transaction((db) =>
          exists(
            db,
            "SELECT 1 FROM jobs WHERE holds_lock=1 AND state<>'interrupted' AND resource NOT LIKE 'account:%'",
          ),
        )
      )
        return;
      const accounts = this.accounts();
      const unreadable = new Set<string>();
      const links = this.nodes.accountLinks(unreadable);
      const busyNodes = new Set(
        accounts.filter((a) => a.busy()).flatMap((a) => (links.get(a.id) ?? []).map((n) => n.id)),
      );
      const active = all.filter(
        (n) =>
          n.lifecycle === 'ready' &&
          n.desired_state === 'running' &&
          n.service === 'active' &&
          !n.blocked &&
          !unreadable.has(n.id) &&
          !busyNodes.has(n.id),
      );
      const now = this.now();
      for (const id of Object.keys(this.data.nodes)) if (!all.some((n) => n.id === id)) delete this.data.nodes[id];
      const receivers = new Set(active.filter((n) => n.transport === 'vyandex').map((n) => n.id));
      if (receivers.size && !unreadable.size)
        for (const account of accounts) {
          const linked = (links.get(account.id) ?? []).map((n) => n.id);
          if (!linked.some((id) => receivers.has(id))) continue;
          const status = account.status(linked);
          if (!status.signed_in) continue;
          const last = this.data.account_refresh?.[account.id] ?? 0;
          if (now - Math.max(last, status.user?.checked_at ?? 0) < 6 * 3600000) continue;
          account.enqueue(WATCHDOG_OWNER, 'refresh-' + identifier(), { kind: 'yandex.refresh' });
          (this.data.account_refresh ??= {})[account.id] = now;
          this.data.last_refresh = now;
          this.save();
          return;
        }
      let due: (typeof active)[number] | undefined;
      for (const node of active) {
        let state = this.data.nodes[node.id];
        if (!state) {
          state = { checked_at: 0, next_at: now + 15 * 60000, failures: 0, status: 'warming_up', restarts: 0 };
          this.data.nodes[node.id] = state;
          continue;
        }
        if (state.next_at <= now && (!due || state.next_at < this.data.nodes[due.id]!.next_at)) due = node;
      }
      // One probe per tick, earliest deadline first, including overdue nodes at the end of the list.
      if (due) {
        const node = due;
        this.jobs.enqueue(WATCHDOG_OWNER, 'probe-' + identifier(), node.id, () => ({
          kind: 'node.watchdog',
          resource: 'node:' + node.id,
          payload: { node_id: node.id },
        }));
      }
      this.save();
    } finally {
      this.ticking = false;
    }
  }
  private async execute(job: StoredJob) {
    const id = parseOwn<{ node_id: string }>(job.payload).node_id,
      node = (await this.nodes.list()).find((n) => n.id === id);
    const now = this.now(),
      state = this.data.nodes[id] ?? { checked_at: 0, next_at: 0, failures: 0, status: 'pending', restarts: 0 };
    this.data.nodes[id] = state;
    const done = (status: State['status'], delay = 15 * 60000) => {
      state.status = status;
      state.checked_at = now;
      state.next_at = now + delay;
      this.save();
    };
    const unreadable = new Set<string>();
    const links = this.nodes.accountLinks(unreadable);
    if (
      !this.data.enabled ||
      unreadable.has(id) ||
      this.accounts().some((account) => account.busy() && links.get(account.id)?.some((n) => n.id === id)) ||
      !node ||
      node.lifecycle !== 'ready' ||
      node.desired_state !== 'running' ||
      node.service !== 'active'
    ) {
      done('skipped');
      return;
    }
    if (!(await this.internet())) {
      done('network_unavailable', 5 * 60000);
      return;
    }
    let health;
    try {
      health = await this.services.health(id);
    } catch (error) {
      // A missing IPC is an unsuccessful health sample.
      log.debug({ node: id, cause: errorKind(error) }, 'watchdog health sample failed');
    }
    const oldBytes = state.bytes_out,
      oldTime = state.sample_at;
    state.bytes_out = health?.bytes_out;
    state.sample_at = now;
    // Do not interrupt a busy Telemost stream with another client. No forced probe during traffic.
    if (
      health &&
      oldBytes !== undefined &&
      oldTime &&
      now > oldTime &&
      (health.bytes_out - oldBytes) / ((now - oldTime) / 1000) > 1000
    ) {
      done('traffic_active');
      return;
    }
    if (health?.running) {
      const sampledAt = this.now();
      await this.sampleDelay();
      let recent;
      try {
        recent = await this.services.health(id);
      } catch {
        /* handled as failed health below */
      }
      if (
        recent &&
        this.now() > sampledAt &&
        (recent.bytes_out - health.bytes_out) / ((this.now() - sampledAt) / 1000) > 1000
      ) {
        state.bytes_out = recent.bytes_out;
        state.sample_at = this.now();
        done('traffic_active');
        return;
      }
      health = recent;
    }
    if (this.abort.signal.aborted) {
      done('interrupted', 5 * 60000);
      return;
    }
    const result = health?.running ? await this.probe(node) : 'failed';
    if (this.abort.signal.aborted) {
      done('interrupted', 5 * 60000);
      return;
    }
    if (!this.data.enabled) {
      done('skipped');
      return;
    }
    if (result === 'ok') {
      state.failures = 0;
      done('healthy');
      return;
    }
    if (result === 'blocked') {
      // Not the node's fault: keep the failure count and retry later without restarting it.
      log.info({ event: 'watchdog_blocked', node: id }, 'tunnel check stopped by a captcha before reaching the node');
      done('probe_blocked', 60 * 60000);
      return;
    }
    state.failures++;
    done('probe_failed', Math.min(6 * 3600000, 5 * 60000 * 2 ** Math.min(state.failures - 1, 7)));
    if (state.failures < 2) return;
    // The job holds the same per-node lock as manual changes; account refresh/logout cannot overlap.
    const current = (await this.nodes.list()).find((n) => n.id === id);
    if (
      !this.data.enabled ||
      current?.desired_state !== 'running' ||
      current.service !== 'active' ||
      current.lifecycle !== 'ready'
    )
      return;
    state.restarts++;
    try {
      await this.nodes.restartInPlace(id);
      log.warn(
        { event: 'watchdog_restart', node: id, failures: state.failures, restarts: state.restarts },
        'node restarted after failed health checks',
      );
    } catch (error) {
      // The node keeps its autostart and desired state: systemd retries it, the next check tells.
      log.warn(
        { event: 'watchdog_restart', node: id, failures: state.failures, restarts: state.restarts, err: error },
        'node restarted after failed health checks, but did not come up in time',
      );
    }
    done('restarted', Math.min(6 * 3600000, 15 * 60000 * 2 ** Math.min(state.failures - 2, 5)));
  }
  private async reconcile(job: StoredJob): Promise<'safe'> {
    const id = parseOwn<{ node_id: string }>(job.payload).node_id;
    // A check changes nothing, and a restart leaves autostart and the desired state alone:
    // whatever was interrupted, systemd keeps or brings the node back. Nothing to undo.
    const state = this.data.nodes[id];
    if (state) {
      state.status = 'interrupted';
      state.next_at = this.now() + 15 * 60000;
      this.save();
    }
    return 'safe';
  }
  async recover(id: string) {
    const job = this.registry.transaction((db) =>
      one<StoredJob>(
        db,
        "SELECT * FROM jobs WHERE resource=? AND kind='node.watchdog' AND state='interrupted' AND holds_lock=1",
        'node:' + id,
      ),
    );
    if (!job) return false;
    await this.reconcile(job);
    this.jobs.update(job.id, 'interrupted', 'result_reviewed', false);
    return true;
  }
  handlers(): Record<string, JobHandler> {
    return {
      'node.watchdog': {
        uncertain: true,
        run: (job) => this.execute(job),
        reconcile: (job) => this.reconcile(job),
        cancel: async () => {},
      },
    };
  }
}
/** Starts a temporary OpenFlux client for the node and waits for HTTP 200 through its SOCKS port. */
export async function probeTunnel(registry: Registry, node: ManagedNode, signal: AbortSignal): Promise<ProbeResult> {
  const directory = registry.layout.nodeDirectory(node.id),
    revision = currentRevision(directory);
  verifyRevision(directory, revision);
  const probe = join(registry.layout.data, 'watchdog/probes', identifier());
  mkdirSync(probe, { mode: 0o700 });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    for (const name of ['client.conf', 'channel.key'])
      atomicWrite(join(probe, name), privateRead(join(directory, 'revisions', revision, name)));
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error();
    const port = address.port;
    await new Promise<void>((r) => server.close(() => r()));
    const args = ['--config=client.conf', '--negotiate', '--socks5=127.0.0.1:' + port];
    if (node.transport === 'mailru') {
      atomicWrite(join(probe, 'cookies.json'), privateRead(join(directory, 'cookies.json')));
      args.push('--cookie-store=cookies.json');
    }
    child = spawn(join(directory, 'engine'), args, { cwd: probe, stdio: ['ignore', 'pipe', 'pipe'] });
    // Only the verdict is kept: the client's output can contain links and session details.
    let failed = false,
      blocked = false;
    const scan = (chunk: Buffer) => {
      if (BLOCKED.test(chunk.toString())) blocked = true;
    };
    child.stdout?.on('data', scan);
    child.stderr?.on('data', scan);
    child.on('error', () => {
      failed = true;
    });
    const deadline = Date.now() + (node.transport === 'vyandex' ? 200000 : 120000);
    while (
      !signal.aborted &&
      !failed &&
      !blocked &&
      child.exitCode === null &&
      child.signalCode === null &&
      Date.now() < deadline
    ) {
      try {
        const result = await run(
          'curl',
          [
            '--silent',
            '--fail',
            '--max-time',
            '10',
            '--socks5-hostname',
            '127.0.0.1:' + port,
            '--output',
            '/dev/null',
            '--write-out',
            '%{http_code}',
            'https://example.com/',
          ],
          { timeout: 12000, maxBuffer: 1024, signal },
        );
        if (result.stdout === '200') return 'ok';
      } catch (error) {
        // Bounded retries; no raw stderr in logs.
        log.debug({ cause: errorKind(error) }, 'internet check failed');
      }
      await sleep(1500);
    }
    return blocked ? 'blocked' : 'failed';
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise<void>((r) => child!.once('close', () => r())), sleep(1500)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((r) => child!.once('close', () => r()));
      }
    }
    rmSync(probe, { recursive: true, force: true });
  }
}
