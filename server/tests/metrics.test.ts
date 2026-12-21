import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Metrics, cpuSample, cpuPercent, memorySample, serviceSamples } from '../core/metrics.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../app.js';
import { setPassword } from '../core/auth.js';
import { Registry } from '../core/registry.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { DeviceMetrics } from './api-types.js';
test('CPU deltas exclude guest counters, first and reset samples are unknown', () => {
  const first = cpuSample('cpu 10 0 10 80 0 0 0 0 100 200\ncpu0 0');
  assert.equal(first.total, 100);
  assert.equal(cpuPercent(first), null);
  assert.equal(cpuPercent(cpuSample('cpu 20 0 20 160 0 0 0 0 200 300'), first), 20);
  assert.equal(cpuPercent(first, first), null);
  assert.equal(cpuPercent(first, { total: 200, idle: 160 }), null);
});
test('available memory, absent swap and unavailable systemd accounting are distinct', () => {
  const memory = memorySample('MemTotal: 1000 kB\nMemAvailable: 600 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n');
  assert.deepEqual(memory.memory, { total: 1024000, used: 409600, available: 614400 });
  assert.equal(memory.swap?.total, 0);
  assert.equal(memorySample('MemTotal: 1000 kB').memory, null);
  const services = serviceSamples(
    'Id=panel.service\nMemoryAccounting=yes\nMemoryCurrent=18446744073709551615\nCPUAccounting=no\nCPUUsageNSec=0\n\nId=node.service\nMemoryAccounting=yes\nMemoryCurrent=123\nCPUAccounting=yes\nCPUUsageNSec=99999999999999999',
  );
  assert.deepEqual(services.get('panel.service'), { state: null, memory: null, cpu: null });
  assert.equal(services.get('node.service')?.cpu, 99999999999999999n);
});
test('resource rows exclude stopped nodes, preserve idle nodes and reset CPU baselines on restart', async () => {
  let now = 100000,
    state = 'inactive';
  const idle = 'a'.repeat(32),
    stopped = 'b'.repeat(32),
    failed = 'c'.repeat(32);
  const catalog = [idle, stopped, failed].map((id) => ({
    id,
    name: id === stopped ? 'boards-old-20261125' : id,
    engine_version: 'v0.17.1',
    lifecycle: 'ready' as const,
    blocked: false,
  }));
  const sample = (id: string, active: string, memory: number, cpu: number) =>
    `Id=${id}\nActiveState=${active}\nMemoryAccounting=yes\nMemoryCurrent=${memory}\nCPUAccounting=yes\nCPUUsageNSec=${cpu}`;
  const metrics = new Metrics('/tmp', () => catalog, {
    now: () => now,
    read: async (path) => {
      if (path === '/proc/stat') return 'cpu 10 0 10 80 0 0 0 0';
      if (path === '/proc/meminfo') return 'MemTotal: 1000 kB\nMemAvailable: 500 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB';
      if (path === '/proc/uptime') return '500 300';
      if (path === '/proc/loadavg') return '0 0 0';
      if (path === '/etc/os-release') return 'PRETTY_NAME="Test Linux"';
      throw Error('absent sensor');
    },
    disk: async () => ({ total: 1000, available: 500, used: 500 }),
    services: async () =>
      [
        sample('openflux-panel-v2.service', 'active', 1024, now),
        sample('openflux-node-v2@' + idle + '.service', 'active', 0, 0),
        sample('openflux-node-v2@' + stopped + '.service', state, 128, now),
        sample('openflux-node-v2@' + failed + '.service', 'failed', 0, 1000000),
      ].join('\n\n'),
  });
  try {
    await metrics.refresh();
    assert.deepEqual(
      metrics.snapshot().services.map((s) => s.node_id),
      [null, idle],
    );
    assert.deepEqual(metrics.snapshot().nodes, catalog);
    now += 10000;
    state = 'active';
    await metrics.refresh();
    assert.equal(metrics.snapshot().services.find((s) => s.node_id === stopped)?.memory_bytes, 128);
    assert.equal(metrics.snapshot().services.find((s) => s.node_id === stopped)?.cpu_percent, null);
    assert.equal(metrics.snapshot().services.find((s) => s.node_id === idle)?.cpu_percent, 0);
    now += 10000;
    state = 'inactive';
    await metrics.refresh();
    assert.deepEqual(
      metrics.snapshot().services.map((s) => s.node_id),
      [null, idle],
    );
    now += 10000;
    state = 'active';
    await metrics.refresh();
    assert.equal(metrics.snapshot().services.find((s) => s.node_id === stopped)?.cpu_percent, null);
  } finally {
    metrics.close();
  }
});
test('shared background cache, sensor absent, errors and parallel readers', async () => {
  let reads = 0,
    commands = 0,
    now = 100000,
    cpu = 0,
    fail = false;
  const catalog = [
    {
      id: 'a'.repeat(32),
      name: 'Рабочая нода',
      engine_version: 'v0.17.0',
      lifecycle: 'ready' as const,
      blocked: false,
    },
  ];
  const metrics = new Metrics('/tmp', () => catalog, {
    now: () => now,
    read: async (path) => {
      reads++;
      if (fail) throw Error('SECRET path error');
      if (path === '/proc/stat') return `cpu ${cpu} 0 10 80 0 0 0 0`;
      if (path === '/proc/meminfo') return 'MemTotal: 1000 kB\nMemAvailable: 500 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB';
      if (path === '/proc/uptime') return '500 300';
      if (path === '/proc/loadavg') return '0.1 0.2 0.3 1/200 100';
      if (path === '/etc/os-release') return 'PRETTY_NAME="Test Linux"';
      throw Error('absent sensor');
    },
    disk: async () => ({ total: 1000, available: 400, used: 500 }),
    services: async (units) => {
      commands++;
      assert.equal(units.length, 2);
      return (
        'Id=openflux-panel-v2.service\nMemoryAccounting=yes\nMemoryCurrent=1024\nCPUAccounting=yes\nCPUUsageNSec=' +
        now * 1000
      );
    },
  });
  try {
    assert.equal(metrics.snapshot().measured_at, null);
    await Promise.all(Array.from({ length: 25 }, () => metrics.refresh()));
    assert.equal(commands, 1);
    const first = metrics.snapshot();
    assert.equal(first.temperature_c, null);
    assert.equal(first.cpu_percent, null);
    assert.equal(first.services[1]?.memory_bytes, null);
    assert.equal(first.errors.length, 0);
    assert.deepEqual(first.nodes, catalog);
    const count = reads;
    for (let i = 0; i < 25; i++) metrics.snapshot();
    assert.equal(reads, count);
    now += 10000;
    cpu = 10;
    await metrics.refresh();
    assert.equal(metrics.snapshot().cpu_percent, 100);
    assert.ok(metrics.snapshot().services[0]?.cpu_percent !== null);
    fail = true;
    now += 10000;
    await metrics.refresh();
    const last = metrics.snapshot();
    assert.equal(last.memory, null);
    assert.equal(last.cpu_percent, null);
    assert.ok(last.errors.includes('memory'));
    assert.ok(!JSON.stringify(last).includes('SECRET'));
  } finally {
    metrics.close();
  }
});
test('metrics API requires authentication and returns bounded cached results', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-metrics-'));
  await setPassword(root, 'test-metrics-password');
  const registry = new Registry(root),
    id = registry.createNode('Нода для обновления', 'telemost'),
    deleted = registry.createNode('Удалённая', 'boards');
  registry.createNode('Прежняя', 'boards');
  registry.transaction((db) => {
    db.prepare('INSERT INTO managed_nodes VALUES (?,?,?,?,?,?,?)').run(
      id,
      'v0.17.0',
      'l3',
      'ready',
      null,
      'a'.repeat(64),
      null,
    );
    db.prepare('INSERT INTO managed_nodes VALUES (?,?,?,?,?,?,?)').run(
      deleted,
      'v0.17.0',
      'l3',
      'deleted',
      null,
      'b'.repeat(64),
      null,
    );
    db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'f'.repeat(32),
      'test',
      'key',
      'hash',
      'node.engine',
      'node:' + id,
      '{}',
      'interrupted',
      'interrupted',
      1,
      new Date().toISOString(),
      new Date().toISOString(),
    );
  });
  registry.close();
  const app = await buildApp({ installation: root });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const headers = { host: 'localhost' };
  assert.equal((await app.inject({ url: '/api/metrics', headers })).statusCode, 401);
  const login = await app.inject({
    url: '/api/login',
    method: 'POST',
    headers: { ...headers, 'x-panel': '1', 'content-type': 'application/json' },
    payload: { password: 'test-metrics-password' },
  });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const responses = await Promise.all(
    Array.from({ length: 12 }, () => app.inject({ url: '/api/metrics', headers: { ...headers, cookie } })),
  );
  for (const response of responses) {
    assert.equal(response.statusCode, 200);
    assert.ok(response.body.length < 65536);
    assert.ok(!response.body.includes(root));
    assert.equal(response.json<DeviceMetrics>().system.architecture, process.arch);
  }
  let snapshot = responses[0]!.json<DeviceMetrics>();
  for (let i = 0; snapshot.nodes === null && i < 120; i++) {
    await delay(25);
    snapshot = (await app.inject({ url: '/api/metrics', headers: { ...headers, cookie } })).json<DeviceMetrics>();
  }
  assert.deepEqual(snapshot.nodes, [
    { id, name: 'Нода для обновления', engine_version: 'v0.17.0', lifecycle: 'ready', blocked: true },
  ]);
  assert.deepEqual(Object.keys(snapshot.nodes[0]!).sort(), ['blocked', 'engine_version', 'id', 'lifecycle', 'name']);
});
test('collection failure is isolated and never rejects background polling', async () => {
  const metrics = new Metrics('/tmp', () => {
    throw Error('private database error');
  });
  try {
    await metrics.refresh();
    const snapshot = metrics.snapshot();
    assert.deepEqual(snapshot.errors, ['collection']);
    assert.equal(snapshot.measured_at, null);
    assert.equal(snapshot.stale, true);
  } finally {
    metrics.close();
  }
});
