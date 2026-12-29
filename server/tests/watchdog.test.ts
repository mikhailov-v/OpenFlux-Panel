import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Registry } from '../core/registry.js';
import { Jobs, JobRunner } from '../core/jobs.js';
import { Watchdog, WATCHDOG_OWNER } from '../core/watchdog.js';
import type { Nodes } from '../core/nodes.js';
import type { YandexAccount } from '../core/yandex/account.js';
import type { NodeServices } from '../core/node-services.js';
import type { ManagedNode } from '../../shared/models.js';
import type { ProbeResult } from '../core/watchdog.js';
function fixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-watchdog-')),
    registry = new Registry(root),
    jobs = new Jobs(registry);
  let now = 1000000,
    network = true,
    busy = false,
    probe: ProbeResult = 'failed',
    traffic = false,
    restartFails = false,
    samples = 0;
  const calls: string[] = [];
  const rows = [1, 2, 3].map((n) => ({
    id: String(n).repeat(32),
    name: 'node' + n,
    transport: 'telemost',
    engine_version: 'v0.17.1',
    mode: 'l3',
    lifecycle: 'ready',
    desired_state: n === 3 ? 'stopped' : 'running',
    service: n === 3 ? 'inactive' : 'active',
    enabled: n !== 3,
    blocked: false,
    last_error: null,
    created_at: '2026-11-01',
    updated_at: '2026-11-01',
  })) satisfies ManagedNode[];
  const nodes = {
    list: async () => rows,
    accountLinks: () => new Map([['yandex', rows]]),
    linkedAccounts: () => rows,
    accountStop: async (id: string) => {
      calls.push('stop:' + id);
      rows.find((n) => n.id === id)!.service = 'inactive';
    },
    accountStart: async (id: string) => {
      calls.push('start:' + id);
      rows.find((n) => n.id === id)!.service = 'active';
    },
    restartInPlace: async (id: string) => {
      calls.push('restart:' + id);
      if (restartFails) throw Error('Core startup timed out');
    },
  } as unknown as Nodes;
  const account = { id: 'yandex', busy: () => busy, status: () => ({ signed_in: false }) } as unknown as YandexAccount;
  const services: NodeServices = {
    control: async () => {},
    states: async () => ({}),
    health: async () => ({ running: true, connected: true, bytes_in: 0, bytes_out: traffic ? ++samples * 200000 : 0 }),
  };
  const watchdog = new Watchdog(
    registry,
    jobs,
    nodes,
    () => [account],
    services,
    async (n) => {
      calls.push('probe:' + n.id);
      return n.id === rows[1]!.id ? 'ok' : probe;
    },
    async () => network,
    () => now,
    async () => {
      now += 2000;
    },
  );
  const cycle = async () => {
    await watchdog.tick();
    const runner = new JobRunner(jobs, watchdog.handlers(), (owner) => owner === WATCHDOG_OWNER);
    runner.wake();
    await new Promise((r) => setTimeout(r, 5));
    await runner.stop();
  };
  t.after(() => {
    watchdog.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    watchdog,
    registry,
    rows,
    calls,
    jobs,
    cycle,
    advance: (ms: number) => {
      now += ms;
    },
    setNetwork: (v: boolean) => {
      network = v;
    },
    setBusy: (v: boolean) => {
      busy = v;
    },
    setProbe: (v: ProbeResult) => {
      probe = v;
    },
    setTraffic: () => {
      traffic = true;
    },
    setRestartFails: () => {
      restartFails = true;
    },
  };
}
test('watchdog selects registry instances, excludes stopped nodes, isolates failures and persists backoff', async (t) => {
  const f = fixture(t);
  await f.cycle();
  assert.equal(f.calls.length, 0);
  f.advance(15 * 60000);
  await f.cycle();
  assert.equal(f.watchdog.status().nodes[f.rows[0]!.id]!.failures, 1);
  assert.equal(f.calls.filter((s) => s.startsWith('restart')).length, 0);
  await f.cycle();
  assert.equal(f.watchdog.status().nodes[f.rows[1]!.id]!.status, 'healthy');
  f.advance(5 * 60000);
  await f.cycle();
  // A restart in place: the node is never stopped or taken out of autostart.
  assert.deepEqual(
    f.calls.filter((s) => /^(start|stop|restart):/.test(s)),
    ['restart:' + f.rows[0]!.id],
  );
  assert.equal(f.watchdog.status().nodes[f.rows[2]!.id], undefined);
  const count = f.calls.length;
  await f.cycle();
  assert.equal(f.calls.length, count);
  f.advance(15 * 60000);
  f.setProbe('ok');
  await f.cycle();
  // The other node's regular check fell due before the restarted node's retry.
  assert.equal(f.calls.at(-1), 'probe:' + f.rows[1]!.id);
  await f.cycle();
  assert.equal(f.watchdog.status().nodes[f.rows[0]!.id]!.failures, 0);
});
test('network loss, account operation and disabled watchdog never restart instances', async (t) => {
  const f = fixture(t);
  await f.cycle();
  f.advance(15 * 60000);
  f.setBusy(true);
  await f.cycle();
  assert.equal(f.calls.length, 0);
  f.setBusy(false);
  f.setNetwork(false);
  await f.cycle();
  assert.equal(f.calls.length, 0);
  assert.equal(f.watchdog.status().nodes[f.rows[0]!.id]!.status, 'network_unavailable');
  f.watchdog.configure(false);
  f.advance(60 * 60000);
  f.setNetwork(true);
  await f.cycle();
  assert.equal(f.calls.length, 0);
});

test('watchdog samples current traffic before first probe and leaves busy streams alone', async (t) => {
  const f = fixture(t);
  await f.cycle();
  f.advance(15 * 60000);
  f.setTraffic();
  await f.cycle();
  assert.equal(f.watchdog.status().nodes[f.rows[0]!.id]!.status, 'traffic_active');
  assert.equal(f.calls.length, 0);
});

test('watchdog refresh uses a separate schedule for each active Volga account', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-watchdog-')),
    registry = new Registry(root),
    jobs = new Jobs(registry);
  const ids = ['yandex', registry.createAccount('yandex', 'Другой').id];
  const rows = ids.map((id, i) => ({
    id: String(i + 1).repeat(32),
    lifecycle: 'ready',
    desired_state: 'running',
    service: 'active',
    transport: 'vyandex',
  }));
  const links = new Map(ids.map((id, i) => [id, [rows[i]]]));
  const refreshed: string[] = [];
  const accounts = ids.map((id) => ({
    id,
    busy: () => false,
    status: () => ({ signed_in: true }),
    enqueue: () => refreshed.push(id),
  })) as unknown as YandexAccount[];
  const nodes = { list: async () => rows, accountLinks: () => links } as unknown as Nodes;
  const watchdog = new Watchdog(
    registry,
    jobs,
    nodes,
    () => accounts,
    undefined,
    undefined,
    undefined,
    () => 7 * 3600000,
  );
  t.after(() => {
    watchdog.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  await watchdog.tick();
  await watchdog.tick();
  await watchdog.tick();
  assert.deepEqual(refreshed, ids);
});
test('node list carries the latest check only for monitored nodes', async (t) => {
  const f = fixture(t);
  const checks = () => new Map(f.watchdog.annotate(f.rows).map((n) => [n.id, n.check]));
  await f.cycle();
  assert.equal(checks().get(f.rows[0]!.id)?.status, 'warming_up');
  assert.equal(checks().get(f.rows[0]!.id)?.checked_at, null);
  // A node that is meant to stay stopped is not monitored, so it has no check result.
  assert.equal(checks().get(f.rows[2]!.id), undefined);
  f.advance(15 * 60000);
  await f.cycle();
  await f.cycle();
  const healthy = checks().get(f.rows[1]!.id)!;
  assert.equal(healthy.status, 'healthy');
  assert.equal(healthy.restarts, 0);
  assert.ok(healthy.checked_at && healthy.next_at && Date.parse(healthy.next_at) > Date.parse(healthy.checked_at));
  assert.equal(checks().get(f.rows[0]!.id)?.status, 'probe_failed');
  assert.equal(checks().get(f.rows[0]!.id)?.failures, 1);
  f.watchdog.configure(false);
  assert.deepEqual(checks().get(f.rows[1]!.id), { ...healthy, status: 'disabled', next_at: null });
});

test('a probe stopped by a captcha neither counts as a failure nor restarts the node', async (t) => {
  const f = fixture(t);
  f.setProbe('blocked');
  await f.cycle();
  for (let i = 0; i < 3; i++) {
    f.advance(60 * 60000);
    await f.cycle();
    await f.cycle();
  }
  const state = f.watchdog.status().nodes[f.rows[0]!.id]!;
  assert.equal(state.status, 'probe_blocked');
  assert.equal(state.failures, 0);
  assert.equal(state.restarts, 0);
  assert.deepEqual(
    f.calls.filter((s) => /^(start|stop|restart):/.test(s)),
    [],
  );
  // The next probe is an hour away, not the usual 15 minutes, so the service is not asked again soon.
  const probes = () => f.calls.filter((c) => c === 'probe:' + f.rows[0]!.id).length,
    before = probes();
  f.advance(20 * 60000);
  await f.cycle();
  await f.cycle();
  assert.equal(probes(), before);
});

test('a check interrupted by a crash leaves the node running', async (t) => {
  const f = fixture(t);
  const id = f.rows[0]!.id;
  const job = f.jobs.enqueue(WATCHDOG_OWNER, 'probe-crash', id, () => ({
    kind: 'node.watchdog',
    resource: 'node:' + id,
    payload: { node_id: id },
  }));
  f.jobs.update(job.id, 'running', 'working', true);
  await new JobRunner(f.jobs, f.watchdog.handlers(), () => true).recover();
  assert.deepEqual(f.calls, []);
  assert.equal(f.rows[0]!.service, 'active');
  const recovered = f.jobs.get(WATCHDOG_OWNER, job.id);
  assert.deepEqual([recovered.state, recovered.progress], ['interrupted', 'result_unknown']);
  // The node is not left locked: the next checks and manual changes go on.
  await f.watchdog.recover(id);
  assert.deepEqual(f.calls, []);
});
test('a restart that does not bring the node up neither blocks nor stops it', async (t) => {
  const f = fixture(t);
  f.setRestartFails();
  await f.cycle();
  f.advance(15 * 60000);
  await f.cycle();
  f.advance(5 * 60000);
  await f.cycle();
  await f.cycle();
  const id = f.rows[0]!.id;
  assert.deepEqual(
    f.calls.filter((s) => /^(start|stop|restart):/.test(s)),
    ['restart:' + id],
  );
  const state = f.watchdog.status().nodes[id]!;
  assert.deepEqual([state.status, state.restarts], ['restarted', 1]);
  // The job completed: nothing is left interrupted or holding the node's lock.
  const left = f.registry.transaction((db) =>
    db.prepare("SELECT state FROM jobs WHERE state<>'succeeded' OR holds_lock=1").all(),
  );
  assert.deepEqual(left, []);
});
for (const count of [16, 100])
  test('watchdog eventually probes every one of ' + count + ' active nodes', async (t) => {
    const f = fixture(t);
    f.setProbe('ok');
    f.rows.length = 2;
    while (f.rows.length < count) f.rows.push({ ...f.rows[0]!, id: f.rows.length.toString(16).padStart(32, '0') });
    await f.cycle();
    f.advance(900000);
    for (let i = 0; i < count; i++) {
      await f.cycle();
      f.advance(90000);
    }
    assert.equal(new Set(f.calls.filter((call) => call.startsWith('probe:'))).size, count);
  });
