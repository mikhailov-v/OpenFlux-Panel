import { ExperimentalUpdates } from '../core/experimental-updates.js';
import { buildLocal } from '../core/experimental.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Registry } from '../core/registry.js';
import { Engines, architecture } from '../core/engine.js';
import { Jobs, JobRunner } from '../core/jobs.js';
import { Nodes } from '../core/nodes.js';
import { sha, currentRevision } from '../core/node-files.js';
import { settings, validateCookies } from '../core/adapters.js';
import type { NodeServices, ServiceState } from '../core/node-services.js';
import type { AccountSummary, JobInput } from '../../shared/models.js';
import { trusting } from './engine-fixture.js';
import { parseOwn } from '../core/json.js';
import type { Operation } from '../core/node-store.js';
/** The node's MAX secret file, current/max.json. */
type MaxSecret = { server_token: string; server_uid: string };
const url = (n: number) => 'https://telemost.yandex.ru/j/' + String(n).padStart(14, '1');
const cookie = '.yandex.ru\tTRUE\t/\tTRUE\t2000000000\tSession_id\tCOOKIE-SECRET\n';
async function fixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-nodes-'));
  const registry = new Registry(root);
  const binary = Buffer.alloc(128);
  binary.set([127, 69, 76, 70, 2, 1]);
  binary.writeUInt16LE(architecture() === 'arm64' ? 183 : 62, 18);
  let build: typeof buildLocal = async () => binary;
  const engines = new Engines(root, {
    build: (commit, progress) => build(commit, progress),
    freeBytes: () => 1e9,
    download: async () => binary,
    releases: trusting(binary),
  });
  await engines.install('v0.17.1');
  const states = new Map<string, ServiceState>();
  const calls: string[] = [];
  let failStart = 0,
    failStop = false;
  const services: NodeServices = {
    async control(action, id) {
      calls.push(action + ':' + id);
      if (action === 'stop' || action === 'pause') {
        if (failStop) throw Error('sudo unavailable');
        states.set(id, { active: 'inactive', enabled: action === 'pause' && !!states.get(id)?.enabled });
      } else {
        states.set(id, {
          active: failStart-- > 0 ? 'failed' : 'active',
          enabled: action === 'start' || !!states.get(id)?.enabled,
        });
      }
    },
    async states(ids) {
      return Object.fromEntries(ids.map((id) => [id, states.get(id) ?? { active: 'inactive', enabled: false }]));
    },
    async health(id) {
      if (states.get(id)?.active !== 'active') throw Error('unavailable');
      return { running: true, connected: false, bytes_in: 0, bytes_out: 0 };
    },
  };
  const jobs = new Jobs(registry),
    nodes = new Nodes(registry, engines, jobs, services, 10, ['v0.17.1', 'v0.18.0']);
  t.after(() => {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  let seq = 0;
  async function perform(input: Parameters<Nodes['enqueue']>[2]) {
    const job = nodes.enqueue('owner', 'request-' + ++seq, input);
    const runner = new JobRunner(jobs, nodes.handlers(), () => true);
    runner.wake();
    for (let i = 0; i < 100 && ['queued', 'running'].includes(jobs.get('owner', job.id).state); i++)
      await new Promise((r) => setTimeout(r, 5));
    await runner.stop();
    return jobs.get('owner', job.id);
  }
  return {
    root,
    setBuild: (fn: typeof buildLocal) => {
      build = fn;
    },
    binary,
    registry,
    engines,
    jobs,
    nodes,
    states,
    services,
    calls,
    perform,
    failNextStart: () => {
      failStart = 1;
    },
    setStopFailure: (value: boolean) => {
      failStop = value;
    },
  };
}
const create = (n: number): Extract<JobInput, { kind: 'node.create' }> => ({
  kind: 'node.create',
  name: 'Node ' + n,
  transport: 'telemost',
  mode: 'l4',
  url: url(n),
  start: true,
});
test('independent same-transport nodes, unique secrets and IPC, delete/restore affect only one', async (t) => {
  const f = await fixture(t);
  const a = await f.perform(create(1)),
    b = await f.perform(create(2));
  assert.equal(a.state, 'succeeded');
  assert.equal(b.state, 'succeeded');
  const rows = await f.nodes.list();
  assert.equal(rows.length, 2);
  const one = rows.find((n) => n.name === 'Node 1')!,
    two = rows.find((n) => n.name === 'Node 2')!;
  const file = (id: string, name: string) => join(f.root, 'data/nodes', id, 'current', name);
  assert.notEqual(readFileSync(file(one.id, 'channel.key'), 'utf8'), readFileSync(file(two.id, 'channel.key'), 'utf8'));
  assert.match(
    readFileSync(file(one.id, 'node.conf'), 'utf8'),
    new RegExp('/run/openflux-node/' + one.id + '/ipc.sock'),
  );
  assert.equal(statSync(file(one.id, 'channel.key')).mode & 0o777, 0o600);
  const key = readFileSync(file(one.id, 'channel.key'));
  assert.throws(() => f.nodes.enqueue('other', 'duplicate-resource', create(1)), /уже используется/);
  assert.throws(
    () => f.nodes.enqueue('owner', 'bad-confirm', { kind: 'node.delete', node_id: one.id, confirm: two.id }),
    /Подтвердите/,
  );
  assert.equal((await f.perform({ kind: 'node.delete', node_id: one.id, confirm: one.id })).state, 'succeeded');
  assert.equal((await f.nodes.list()).length, 1);
  assert.equal((await f.nodes.list(true))[0]!.id, one.id);
  assert.equal(f.states.get(two.id)!.active, 'active');
  assert.equal(f.states.get(one.id)!.enabled, false);
  assert.equal((await f.perform({ kind: 'node.restore', node_id: one.id })).state, 'succeeded');
  assert.equal(f.states.get(one.id)!.active, 'inactive');
  assert.deepEqual(readFileSync(file(one.id, 'channel.key')), key);
});
test('failed reconfiguration restores previous revision, key and running state', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  const node = (await f.nodes.list())[0]!;
  const directory = join(f.root, 'data/nodes', node.id);
  const revision = currentRevision(directory);
  const key = readFileSync(join(directory, 'current/channel.key'));
  f.failNextStart();
  const failed = await f.perform({ kind: 'node.configure', node_id: node.id, url: url(3), mode: 'l4' });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.progress, 'update_reverted');
  assert.equal(currentRevision(directory), revision);
  assert.deepEqual(readFileSync(join(directory, 'current/channel.key')), key);
  assert.equal(f.states.get(node.id)!.active, 'active');
  assert.equal((await f.nodes.detail(node.id)).settings.url, url(1));
  assert.equal((await f.perform(create(3))).state, 'succeeded'); // the failed update released only its new URL claim
});
test('duplicate needs a new resource and creates a new key; outside edits are not overwritten', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  const source = (await f.nodes.list())[0]!;
  const copy = await f.perform({
    kind: 'node.duplicate',
    source_id: source.id,
    name: 'Copy',
    url: url(2),
    start: false,
  });
  assert.equal(copy.state, 'succeeded');
  const nodes = await f.nodes.list();
  const second = nodes.find((n) => n.id !== source.id)!;
  const key = (id: string) => readFileSync(join(f.root, 'data/nodes', id, 'current/channel.key'), 'utf8');
  assert.notEqual(key(source.id), key(second.id));
  assert.equal(second.desired_state, 'stopped');
  const path = join(f.root, 'data/nodes', source.id, 'current/node.conf');
  writeFileSync(path, 'external change');
  assert.throws(
    () =>
      f.nodes.enqueue('owner', 'outside-edit', { kind: 'node.configure', node_id: source.id, url: url(4), mode: 'l4' }),
    /вне панели/,
  );
  assert.equal(readFileSync(path, 'utf8'), 'external change');
  assert.equal((await f.perform({ kind: 'node.delete', node_id: source.id, confirm: source.id })).state, 'succeeded');
});
test('failed start is stopped and disabled; an unconfirmed stop retains the operation lock', async (t) => {
  const f = await fixture(t);
  f.failNextStart();
  const failed = await f.perform(create(1));
  assert.equal(failed.state, 'failed');
  const node = (await f.nodes.list())[0]!;
  assert.equal(node.desired_state, 'stopped');
  assert.equal(f.states.get(node.id)!.enabled, false);
  assert.equal((await f.perform({ kind: 'node.start', node_id: node.id })).state, 'succeeded');
  assert.equal((await f.nodes.list())[0]!.lifecycle, 'ready');
  f.setStopFailure(true);
  const unknown = await f.perform({ kind: 'node.delete', node_id: node.id, confirm: node.id });
  assert.equal(unknown.state, 'interrupted');
  assert.equal(unknown.holds_lock, 1);
  assert.equal((await f.nodes.list())[0]!.lifecycle, 'ready');
  assert.throws(() => f.nodes.enqueue('owner', 'blocked', { kind: 'node.stop', node_id: node.id }), /незавершённое/);
  assert.equal((await f.nodes.list())[0]!.blocked, true);
  await assert.rejects(f.nodes.recoverBlocked(node.id));
  assert.equal(f.jobs.get('owner', unknown.id).holds_lock, 1);
  f.setStopFailure(false);
  await f.nodes.recoverBlocked(node.id);
  assert.equal(f.states.get(node.id)!.enabled, false);
  assert.equal(f.jobs.get('owner', unknown.id).holds_lock, 0);
  assert.equal((await f.nodes.list())[0]!.blocked, false);
  assert.equal((await f.perform({ kind: 'node.start', node_id: node.id })).state, 'succeeded');
});
test('queued cancellation releases pending claims; repeated deleted operation keeps its ID', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  const node = (await f.nodes.list())[0]!;
  const job = f.nodes.enqueue('owner', 'cancel-config', {
    kind: 'node.configure',
    node_id: node.id,
    url: url(2),
    mode: 'l4',
  });
  const runner = new JobRunner(f.jobs, f.nodes.handlers(), () => false);
  runner.wake();
  await runner.stop();
  assert.equal(f.jobs.get('owner', job.id).state, 'interrupted');
  assert.equal(f.states.get(node.id)!.active, 'active');
  assert.equal((await f.perform(create(2))).state, 'succeeded');
  const input = { kind: 'node.delete', node_id: node.id, confirm: node.id } as const;
  const deletion = await f.perform(input);
  const replay = f.nodes.enqueue('owner', deletion.request_key, input);
  assert.equal(replay.id, deletion.id);
});
test('Volga credentials are private files and absent from jobs, list and database', async (t) => {
  const f = await fixture(t);
  const input = {
    ...create(1),
    transport: 'vyandex' as const,
    url: 'https://docs.yandex.ru/edit/d/test-document-id',
    cookies: cookie,
    start: false,
  };
  const job = await f.perform(input);
  assert.equal(job.state, 'succeeded');
  assert.ok(!JSON.stringify(job).includes('COOKIE-SECRET'));
  assert.ok(!JSON.stringify(await f.nodes.list()).includes('COOKIE-SECRET'));
  assert.ok(!readFileSync(f.registry.layout.database).includes(Buffer.from('COOKIE-SECRET')));
  const row = (await f.nodes.list())[0]!;
  assert.match(readFileSync(join(f.root, 'data/nodes', row.id, 'current/yandex-cookies.txt'), 'utf8'), /COOKIE-SECRET/);
  assert.equal(statSync(join(f.root, 'data/nodes', row.id, 'current/yandex-cookies.txt')).mode & 0o777, 0o600);
});
test('adapter validation rejects injected config, wrong service, unknown version and foreign cookies', async (t) => {
  for (const bad of [
    url(1) + '\nRole = client',
    url(1) + ';evil',
    'http://telemost.yandex.ru/j/123456789012',
    'https://telemost.yandex.ru.evil/j/123456789012',
  ])
    assert.throws(() => settings('telemost', bad, 'l4'));
  assert.throws(() => settings('unknown', url(1), 'l4'));
  assert.throws(() => settings('telemost', url(1), 'shell'));
  assert.throws(() => validateCookies(cookie.replace('.yandex.ru', '.evil.test')));
  assert.throws(() => validateCookies(cookie.replace('Session_id', 'other')));
  const f = await fixture(t);
  assert.throws(() => f.nodes.enqueue('owner', 'bad-engine', { ...create(1), version: 'v0.13.0' }), /v0.17.1/);
  assert.throws(
    () => f.nodes.enqueue('owner', 'missing-engine', { ...create(1), version: 'v0.18.0' }),
    (error) => (error as { code?: string }).code === 'engine_missing',
  );
});
test('restart after a published but unfinished update restores the old revision without automatic start', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  const node = (await f.nodes.list())[0]!;
  const directory = join(f.root, 'data/nodes', node.id),
    before = currentRevision(directory);
  const job = f.nodes.enqueue('owner', 'crashed-update', {
    kind: 'node.configure',
    node_id: node.id,
    url: url(2),
    mode: 'l4',
  });
  // Model the durable boundary immediately before the operation completion marker.
  await f.nodes.execute(job);
  const path = join(f.root, 'data/operations', parseOwn<{ operation_id: string }>(job.payload).operation_id + '.json');
  const operation = parseOwn<Operation>(readFileSync(path, 'utf8'));
  operation.phase = 'working';
  writeFileSync(path, JSON.stringify(operation));
  f.jobs.update(job.id, 'running', 'working', true);
  assert.notEqual(currentRevision(directory), before);
  const runner = new JobRunner(f.jobs, f.nodes.handlers(), () => true);
  await runner.recover();
  await runner.stop();
  assert.equal(currentRevision(directory), before);
  assert.equal(f.states.get(node.id)!.enabled, false);
  assert.equal(
    f.registry.transaction((db) =>
      db.prepare('SELECT node_id FROM node_resources WHERE resource_hash=?').get(sha(url(1))),
    )?.node_id,
    node.id,
  );
  assert.equal(f.jobs.get('owner', job.id).state, 'interrupted');
  assert.equal(f.jobs.get('owner', job.id).holds_lock, 0);
  assert.equal((await f.perform(create(2))).state, 'succeeded');
});

const maxInput = (n: number): Extract<JobInput, { kind: 'node.create' }> => ({
  kind: 'node.create',
  name: 'MAX ' + n,
  transport: 'oneme',
  url: '',
  mode: 'l3',
  start: true,
  max: {
    server_uid: String(100 + n),
    server_token: 'server-' + String(n).repeat(120),
    client_token: 'client-' + String(n).repeat(120),
  },
});
test('MAX has role-specific private tokens, receiver/token reservations and independent copies', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.perform(maxInput(1))).state, 'succeeded');
  const one = (await f.nodes.list())[0]!;
  const file = (id: string, name: string) => join(f.root, 'data/nodes', id, 'current', name);
  const server = readFileSync(file(one.id, 'node.conf'), 'utf8'),
    client = readFileSync(file(one.id, 'client.conf'), 'utf8');
  assert.ok(server.includes(maxInput(1).max!.server_token!));
  assert.ok(!server.includes(maxInput(1).max!.client_token!));
  assert.ok(client.includes(maxInput(1).max!.client_token!));
  assert.ok(!client.includes(maxInput(1).max!.server_token!));
  assert.match(server, /Mode = l3/);
  assert.equal(statSync(file(one.id, 'max.json')).mode & 0o777, 0o600);
  const publicData = JSON.stringify([await f.nodes.list(), await f.nodes.detail(one.id), f.jobs.list('owner')]);
  assert.ok(!publicData.includes(maxInput(1).max!.server_token!));
  assert.ok(!publicData.includes(maxInput(1).max!.client_token!));
  for (const path of [f.registry.layout.database, f.registry.layout.database + '-wal'])
    if (requireExists(path)) assert.ok(!readFileSync(path).includes(Buffer.from(maxInput(1).max!.server_token!)));
  assert.throws(
    () => f.nodes.enqueue('owner', 'same-receiver', { ...maxInput(2), max: { ...maxInput(2).max, server_uid: '101' } }),
    /уже используется/,
  );
  assert.throws(
    () =>
      f.nodes.enqueue('owner', 'same-token', {
        ...maxInput(2),
        max: { ...maxInput(2).max, server_token: maxInput(1).max!.server_token },
      }),
    /уже используется/,
  );
  assert.throws(
    () =>
      f.nodes.enqueue('owner', 'copy-without-account', {
        kind: 'node.duplicate',
        source_id: one.id,
        name: 'Copy',
        url: '',
        start: false,
      }),
    /токены/,
  );
  assert.equal(
    (
      await f.perform({
        kind: 'node.duplicate',
        source_id: one.id,
        name: 'Copy',
        url: '',
        start: false,
        max: maxInput(2).max,
      })
    ).state,
    'succeeded',
  );
  const two = (await f.nodes.list()).find((n) => n.id !== one.id)!;
  assert.notEqual(readFileSync(file(one.id, 'channel.key'), 'utf8'), readFileSync(file(two.id, 'channel.key'), 'utf8'));
});
function requireExists(path: string) {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}
test('MAX edit preserves omitted secrets, reverts failed changes and reclaims receiver on restore', async (t) => {
  const f = await fixture(t);
  await f.perform(maxInput(1));
  const node = (await f.nodes.list())[0]!;
  const secretPath = join(f.root, 'data/nodes', node.id, 'current/max.json');
  assert.equal(
    (await f.perform({ kind: 'node.configure', node_id: node.id, url: '', mode: 'l3', max: { server_uid: '101' } }))
      .state,
    'succeeded',
  );
  assert.equal(parseOwn<MaxSecret>(readFileSync(secretPath, 'utf8')).server_token, maxInput(1).max!.server_token);
  f.failNextStart();
  const result = await f.perform({
    kind: 'node.configure',
    node_id: node.id,
    url: '',
    mode: 'l3',
    max: maxInput(2).max,
  });
  assert.equal(result.progress, 'update_reverted');
  assert.equal(parseOwn<MaxSecret>(readFileSync(secretPath, 'utf8')).server_uid, '101');
  assert.equal((await f.perform(maxInput(2))).state, 'succeeded');
  await f.perform({ kind: 'node.delete', node_id: node.id, confirm: node.id });
  await f.perform(maxInput(1));
  assert.throws(
    () => f.nodes.enqueue('owner', 'restore-occupied', { kind: 'node.restore', node_id: node.id }),
    /уже используется/,
  );
});
test('MAX rejects injected credentials and unrelated fields; the old Yandex transport is rejected', async (t) => {
  const f = await fixture(t),
    base = maxInput(1);
  for (const max of [
    { ...base.max, server_uid: '9223372036854775808' },
    { ...base.max, server_uid: '1\nRole=exit' },
    { ...base.max, server_token: 'x\nRole=exit' },
    { ...base.max, client_token: base.max!.server_token },
  ])
    assert.throws(() => f.nodes.enqueue('owner', 'invalid', { ...base, max }));
  assert.throws(() => f.nodes.enqueue('owner', 'max-url', { ...base, url: url(1) }), /ссылка/);
  assert.throws(() => f.nodes.enqueue('owner', 'max-cookie', { ...base, cookies: cookie }), /cookies/);
  assert.throws(() => f.nodes.enqueue('owner', 'extra-token', { ...create(1), max: base.max }), /Токены MAX/);
  assert.throws(() => settings('yandex', 'https://docs.yandex.ru/edit/d/legacy-document', 'l3'), /адаптера/);
});

async function olderEngine(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  await f.engines.install('v0.17.0');
  f.registry.transaction((db) =>
    db.prepare('UPDATE managed_nodes SET engine_version=? WHERE node_id=?').run('v0.17.0', id),
  );
  const path = join(f.root, 'data/nodes', id, 'engine');
  unlinkSync(path);
  symlinkSync(join(f.root, 'runtime/engines/v0.17.0', architecture(), 'openflux'), path);
}
test('selected engine update and rollback preserve keys and isolate the other node; journal is safe across sessions', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  await f.perform(create(2));
  const [a, b] = await f.nodes.list();
  await olderEngine(f, a!.id);
  const key = readFileSync(join(f.root, 'data/nodes', a!.id, 'current/channel.key'));
  const update = await f.perform({ kind: 'node.engine', node_id: a!.id, version: 'v0.17.1' });
  assert.equal(update.state, 'succeeded');
  let node = (await f.nodes.list()).find((n) => n.id === a!.id)!;
  assert.equal(node.engine_version, 'v0.17.1');
  assert.equal(node.previous_engine, 'v0.17.0');
  assert.equal(f.states.get(b!.id)!.active, 'active');
  assert.equal((await f.perform({ kind: 'node.engine-rollback', node_id: a!.id })).state, 'succeeded');
  node = (await f.nodes.list()).find((n) => n.id === a!.id)!;
  assert.equal(node.engine_version, 'v0.17.0');
  assert.equal(node.previous_engine, 'v0.17.1');
  assert.deepEqual(readFileSync(join(f.root, 'data/nodes', a!.id, 'current/channel.key')), key);
  const journal = f.nodes.events(a!.id);
  assert.equal(journal.events.length, 3);
  const filtered = f.nodes.events(a!.id, { q: 'Откат', state: 'succeeded', page: '9', size: '10' });
  assert.deepEqual(
    filtered.events.map((event) => event.kind),
    ['node.engine-rollback'],
  );
  assert.ok('total' in filtered && filtered.total === 1 && filtered.query.page === 1);
  assert.deepEqual(f.nodes.events(a!.id, { state: 'running' }).events, []);
  assert.ok(!JSON.stringify(journal).includes('payload'));
  assert.ok(!JSON.stringify(journal).includes('owner'));
  assert.ok(!JSON.stringify(journal).includes(key.toString().trim()));
  assert.throws(
    () => f.nodes.enqueue('owner', 'unsupported-update', { kind: 'node.engine', node_id: a!.id, version: 'v99.0.0' }),
    /проверены/,
  );
});
test('failed engine start restores previous engine; stopped node remains stopped after update', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  const id = (await f.nodes.list())[0]!.id;
  await olderEngine(f, id);
  f.failNextStart();
  const job = await f.perform({ kind: 'node.engine', node_id: id, version: 'v0.17.1' });
  assert.equal(job.state, 'failed');
  assert.equal(job.progress, 'update_reverted');
  assert.equal((await f.nodes.list())[0]!.engine_version, 'v0.17.0');
  assert.equal(f.states.get(id)!.active, 'active');
  await f.perform({ kind: 'node.stop', node_id: id });
  assert.equal((await f.perform({ kind: 'node.engine', node_id: id, version: 'v0.17.1' })).state, 'succeeded');
  assert.equal(f.states.get(id)!.active, 'inactive');
  assert.equal(f.states.get(id)!.enabled, false);
});
test('interrupted engine switch restores old symlink and releases lock without restarting', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  const id = (await f.nodes.list())[0]!.id;
  await olderEngine(f, id);
  const job = f.nodes.enqueue('owner', 'crash-update', { kind: 'node.engine', node_id: id, version: 'v0.17.1' });
  const path = join(f.root, 'data/operations', parseOwn<{ operation_id: string }>(job.payload).operation_id + '.json');
  const op = parseOwn<Operation>(readFileSync(path, 'utf8'));
  op.phase = 'working';
  op.wasRunning = true;
  op.wasEnabled = true;
  writeFileSync(path, JSON.stringify(op));
  const link = join(f.root, 'data/nodes', id, 'engine');
  unlinkSync(link);
  symlinkSync(join(f.root, 'runtime/engines/v0.17.1', architecture(), 'openflux'), link);
  f.jobs.update(job.id, 'running', 'working', true);
  await new JobRunner(f.jobs, f.nodes.handlers(), () => true).recover();
  assert.equal(f.jobs.get('owner', job.id).state, 'interrupted');
  assert.equal(f.jobs.get('owner', job.id).holds_lock, 0);
  assert.equal((await f.nodes.list())[0]!.engine_version, 'v0.17.0');
  assert.equal(f.states.get(id)!.active, 'inactive');
});
test('unprepared L3 never starts a managed process', async (t) => {
  const f = await fixture(t);
  f.nodes.requireL3 = async () => {
    throw Error('Not ready');
  };
  const job = await f.perform({ ...create(1), mode: 'l3' });
  assert.equal(job.state, 'failed');
  assert.ok(!f.calls.some((call) => call.startsWith('start:')));
});

test('engine update preserves disabled autostart of a running node', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  const id = (await f.nodes.list())[0]!.id;
  await olderEngine(f, id);
  f.states.set(id, { active: 'active', enabled: false });
  assert.equal((await f.perform({ kind: 'node.engine', node_id: id, version: 'v0.17.1' })).state, 'succeeded');
  assert.equal(f.states.get(id)!.active, 'active');
  assert.equal(f.states.get(id)!.enabled, false);
});

test('permanent deletion requires soft deletion and confirmation, removes private files and preserves another node', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  await f.perform(create(2));
  const [one, two] = await f.nodes.list();
  assert.throws(
    () => f.nodes.enqueue('owner', 'purge-active', { kind: 'node.purge', node_id: one!.id, confirm: one!.id }),
    /ранее удалённую/,
  );
  await f.perform({ kind: 'node.delete', node_id: one!.id, confirm: one!.id });
  assert.throws(
    () => f.nodes.enqueue('owner', 'purge-confirm', { kind: 'node.purge', node_id: one!.id, confirm: two!.id }),
    /Подтвердите/,
  );
  const job = await f.perform({ kind: 'node.purge', node_id: one!.id, confirm: one!.id });
  assert.equal(job.state, 'succeeded');
  assert.equal(requireExists(join(f.root, 'data/nodes', one!.id)), false);
  assert.equal((await f.nodes.list('all')).length, 1);
  assert.equal((await f.nodes.list())[0]?.id, two!.id);
  assert.equal(f.states.get(two!.id)?.active, 'active');
  const { readdirSync } = await import('node:fs');
  for (const file of readdirSync(join(f.root, 'data/operations')))
    assert.notEqual(parseOwn<Operation>(readFileSync(join(f.root, 'data/operations', file), 'utf8')).node_id, one!.id);
  assert.equal(
    f.nodes.enqueue('owner', job.request_key, { kind: 'node.purge', node_id: one!.id, confirm: one!.id }).id,
    job.id,
  );
});
test('permanent deletion retains files on an unconfirmed stop and recovers partial removal after restart', async (t) => {
  const f = await fixture(t);
  await f.perform(create(1));
  const id = (await f.nodes.list())[0]!.id;
  await f.perform({ kind: 'node.delete', node_id: id, confirm: id });
  f.setStopFailure(true);
  const job = await f.perform({ kind: 'node.purge', node_id: id, confirm: id });
  assert.equal(job.state, 'interrupted');
  assert.equal(job.holds_lock, 1);
  assert.equal(requireExists(join(f.root, 'data/nodes', id, 'current/channel.key')), true);
  f.setStopFailure(false);
  rmSync(join(f.root, 'data/nodes', id), { recursive: true }); // Crash after files were removed, before the registry transaction.
  await f.nodes.recoverBlocked(id);
  assert.equal(f.jobs.get('owner', job.id).holds_lock, 0);
  assert.equal((await f.nodes.list('all')).length, 0);
  f.jobs.update(job.id, 'running', 'working', true); // Crash just after the registry transaction.
  const runner = new JobRunner(f.jobs, f.nodes.handlers(), () => true);
  await runner.recover();
  await runner.stop();
  assert.equal(f.jobs.get('owner', job.id).state, 'succeeded');
  assert.equal(f.jobs.get('owner', job.id).holds_lock, 0);
});

test('MAX profiles resolve tokens by role and stay protected while a node references them', async (t) => {
  const { Accounts } = await import('../core/accounts.js');
  const f = await fixture(t);
  const profiles = new Accounts(f.registry, f.nodes, f.jobs, () => true);
  const server = profiles.create('max', 'Сервер').id,
    client = profiles.create('max', 'Клиент').id;
  const a = 'server'.repeat(25),
    b = 'client'.repeat(25);
  profiles.setMax(server, { token: a, viewer_id: '123' });
  profiles.setMax(client, { token: b });
  const input = { ...maxInput(1), max: undefined, max_accounts: { server, client } };
  assert.throws(
    () => f.nodes.enqueue('owner', 'wrong', { ...input, max_accounts: { server: 'yandex', client } }),
    /сервису/,
  );
  assert.throws(
    () => f.nodes.enqueue('owner', 'same', { ...input, max_accounts: { server, client: server } }),
    /разных/,
  );
  const job = f.nodes.enqueue('owner', 'create-profile-pair', input);
  await assert.rejects(profiles.logout(server), /используется/);
  assert.throws(() => profiles.remove(server), /используется/);
  const runner = new JobRunner(f.jobs, f.nodes.handlers(), () => true);
  runner.wake();
  await new Promise((r) => setTimeout(r, 5));
  await runner.stop();
  assert.equal(f.jobs.get('owner', job.id).state, 'succeeded');
  const node = (await f.nodes.list())[0]!;
  const rev = join(f.root, 'data/nodes', node.id, 'current');
  assert.ok(readFileSync(join(rev, 'node.conf'), 'utf8').includes(a));
  assert.ok(readFileSync(join(rev, 'client.conf'), 'utf8').includes(b));
  assert.ok(!readFileSync(join(rev, 'client.conf'), 'utf8').includes(a));
  assert.deepEqual((await f.nodes.detail(node.id)).settings.max_accounts, { server, client });
  assert.throws(() => profiles.remove(client), /используется/);
  assert.throws(() => profiles.setMax(server, { token: b }), /используется/);
  await f.perform({ kind: 'node.delete', node_id: node.id, confirm: node.id });
  assert.throws(() => profiles.remove(server), /используется/);
  await f.perform({ kind: 'node.purge', node_id: node.id, confirm: node.id });
  profiles.remove(client);
  profiles.remove(server);
  assert.equal(f.registry.getAccount(client), undefined);
});

test('Mail.ru nodes bind only configured Mail.ru accounts and isolate the node and client credentials', async (t) => {
  const { Accounts } = await import('../core/accounts.js');
  const f = await fixture(t),
    accounts = new Accounts(f.registry, f.nodes, f.jobs, () => true);
  const first = accounts.create('mailru', 'Первая почта').id,
    second = accounts.create('mailru', 'Вторая почта').id;
  const document = 'https://cloud.mail.ru/public/Test/Doc';
  const input = { ...create(1), transport: 'mailru' as const, url: document, account_id: first };
  const exported = '#HttpOnly_.mail.ru\tTRUE\t/\tTRUE\t0\tMpop\tSESSION_ONE';
  assert.throws(() => f.nodes.enqueue('owner', 'wrong', { ...input, account_id: 'yandex' }), /другому сервису/);
  assert.throws(() => f.nodes.enqueue('owner', 'unconfigured', input), /Войдите в выбранный аккаунт Mail.ru/);
  assert.throws(() => accounts.setMailru(first, exported.replace('.mail.ru', '.mail.ru.example')), /Mpop/);
  assert.throws(() => accounts.setMailru(first, exported.replace('\t0\t', '\t1\t')), /Mpop/);
  accounts.setMailru(first, exported + '\n.evil.test\tTRUE\t/\tTRUE\t0\tt\tFOREIGN');
  accounts.setMailru(second, exported.replace('ONE', 'TWO'));
  const path = join(f.registry.layout.accountDirectory(first), 'mailru.json');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { Mpop: 'SESSION_ONE' });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(
    () => f.nodes.enqueue('owner', 'foreign-url', { ...input, url: 'https://cloud.mail.ru.example/public/Test/Doc' }),
    /ссылка/,
  );
  assert.throws(() => f.nodes.enqueue('owner', 'wrong-yandex', { ...create(2), account_id: first }), /другому сервису/);
  assert.equal((await f.perform(input)).state, 'succeeded');
  const node = (await f.nodes.list())[0]!,
    directory = f.registry.layout.nodeDirectory(node.id);
  assert.equal(readFileSync(join(directory, 'current/account-id'), 'utf8').trim(), first);
  assert.match(readFileSync(join(directory, 'current/node.conf'), 'utf8'), /RefusePeerLogin = yes/);
  assert.doesNotMatch(readFileSync(join(directory, 'current/client.conf'), 'utf8'), /Mpop|SESSION|RefusePeerLogin/);
  assert.doesNotMatch(JSON.stringify(accounts.list()), /Mpop|SESSION/);
  assert.throws(() => accounts.remove(first), /используется/);
  assert.throws(
    () =>
      f.nodes.enqueue('owner', 'detach', {
        kind: 'node.configure',
        node_id: node.id,
        mode: 'l4',
        url: document,
        account_id: null,
      }),
    /Выберите аккаунт Mail.ru/,
  );
  const runtime = join(directory, 'cookies.json'),
    stamp = join(directory, 'mailru-seed');
  writeFileSync(runtime, JSON.stringify({ [document]: { Mpop: 'REFRESHED' } }), { mode: 0o600 });
  writeFileSync(stamp, 'old-stamp', { mode: 0o600 });
  f.failNextStart();
  const change = {
    kind: 'node.configure' as const,
    node_id: node.id,
    mode: 'l4' as const,
    url: document,
    account_id: second,
  };
  assert.equal((await f.perform(change)).progress, 'update_reverted');
  assert.equal(readFileSync(join(directory, 'current/account-id'), 'utf8').trim(), first);
  assert.equal(
    parseOwn<Record<string, Record<string, string>>>(readFileSync(runtime, 'utf8'))[document]!.Mpop,
    'REFRESHED',
  );
  assert.equal(readFileSync(stamp, 'utf8'), 'old-stamp');
  assert.equal((await f.perform(change)).state, 'succeeded');
  assert.equal(
    (await f.perform({ kind: 'node.duplicate', source_id: node.id, name: 'Копия', url: document + '2', start: false }))
      .state,
    'succeeded',
  );
  assert.equal(accounts.list().find((a) => a.id === second)?.nodes.length, 2);
  assert.equal((await f.perform({ kind: 'node.restart', node_id: node.id })).state, 'succeeded');
  accounts.remove(first);
});

test('experimental replacement requires the exact preview and purges only the old dev nodes, including trash', async (t) => {
  const f = await fixture(t);
  let commit = 'a'.repeat(40);
  const updates = new ExperimentalUpdates(f.registry, f.engines, f.nodes, f.jobs, async () => ({
    commit,
    date: '2026-12-12',
    message: 'test',
    passed: false,
  }));
  let seq = 0;
  async function replace() {
    const preview = await updates.check();
    const job = updates.enqueue('owner', 'dev-' + ++seq, preview.confirm);
    const runner = new JobRunner(f.jobs, { 'engine.experimental': updates.handler() }, () => true);
    runner.wake();
    await runner.stop();
    return f.jobs.get('owner', job.id);
  }
  assert.equal((await replace()).state, 'succeeded');
  const version = 'dev-aaaaaaaaaaaa';
  await f.perform(create(1));
  await f.perform({ ...create(2), version });
  await f.perform({ ...create(3), version });
  const trash = (await f.nodes.list()).find((n) => n.name === 'Node 3')!;
  await f.perform({ kind: 'node.delete', node_id: trash.id, confirm: trash.id });
  commit = 'b'.repeat(40);
  const preview = await updates.check();
  assert.equal(preview.nodes.length, 2);
  await f.perform({ ...create(4), version });
  assert.throws(() => updates.enqueue('owner', 'stale', preview.confirm), /подтвердите/);
  f.setBuild(async () => {
    throw Error('offline');
  });
  assert.equal((await replace()).progress, 'build_failed');
  // No build service on the device, as on a development panel.
  f.setBuild((sha, progress) => buildLocal(sha, progress, '/nonexistent/engine-builder.sock'));
  assert.equal((await replace()).progress, 'builder_unavailable');
  assert.equal((await f.nodes.list('all')).length, 4);
  f.setBuild(async () => {
    f.registry.renameNode(trash.id, 'changed');
    return f.binary;
  });
  assert.equal((await replace()).progress, 'experimental_changed');
  f.setBuild(async () => f.binary);
  f.setStopFailure(true);
  assert.equal((await replace()).progress, 'experimental_cleanup');
  assert.equal((await f.nodes.list('all')).length, 4);
  assert.ok(f.engines.verify(version));
  f.setStopFailure(false);
  assert.equal((await replace()).state, 'succeeded');
  assert.deepEqual(
    (await f.nodes.list('all')).map((n) => n.engine_version),
    ['v0.17.1'],
  );
  assert.deepEqual(
    f.engines
      .list()
      .map((e) => e.version)
      .sort(),
    ['dev-bbbbbbbbbbbb', 'v0.17.1'],
  );
});

test('MAX logout protects credentials and node links until acknowledged and keeps the token on failure', async (t) => {
  const { Accounts } = await import('../core/accounts.js');
  const { MaxLogin } = await import('../core/max-login.js');
  const f = await fixture(t);
  const login = new MaxLogin();
  const accounts = new Accounts(f.registry, f.nodes, f.jobs, () => true, login);
  const server = accounts.create('max', 'Server').id,
    client = accounts.create('max', 'Client').id;
  const profile = { token: 'A'.repeat(150), viewer_id: '123' };
  accounts.setMax(server, profile);
  accounts.setMax(client, { token: 'C'.repeat(150) });
  const status = (id = server): AccountSummary => accounts.list().find((a) => a.id === id)!;
  let rejectLogout!: (error: Error) => void;
  const result = new Promise<void>((_, reject) => {
    rejectLogout = reject;
  });
  const rotated = { ...profile, token: 'B'.repeat(150) };
  login.logout = (saved, rotate) => {
    assert.deepEqual(saved, profile);
    rotate(rotated);
    return result;
  };
  const pending = accounts.logout(server);
  assert.equal(status().configured, true);
  assert.equal(status().busy, true);
  await assert.rejects(accounts.logout(server, true), /Дождитесь/);
  assert.throws(() => accounts.setMax(server, profile), /Дождитесь/);
  assert.throws(() => accounts.remove(server), /Дождитесь/);
  assert.throws(
    () => f.nodes.enqueue('owner', 'busy', { ...maxInput(1), max: undefined, max_accounts: { server, client } }),
    /Дождитесь/,
  );
  rejectLogout(new Error('private'));
  await assert.rejects(pending, { code: 'max_logout_unconfirmed' });
  assert.equal(status().busy, false);
  assert.equal(status().configured, true);
  login.logout = async (saved) => {
    assert.deepEqual(saved, rotated);
  };
  await accounts.logout(server);
  assert.equal(status().configured, false);
  assert.equal(status(client).configured, true);
});
for (const kind of ['node.configure', 'node.engine'] as const) {
  test(
    kind + ' refuses transitions and preserves autostart, activity and intent across rollback and success',
    async (t) => {
      const f = await fixture(t);
      await f.perform(create(1));
      const { id } = (await f.nodes.list())[0]!;
      if (kind === 'node.engine') await olderEngine(f, id);
      const change = () =>
        f.perform(
          kind === 'node.engine'
            ? { kind, node_id: id, version: 'v0.17.1' }
            : { kind, node_id: id, mode: 'l4', url: url(2) },
        );
      const unavailable = t.mock.method(f.services, 'states', async () => {
        throw Error('systemd unavailable');
      });
      assert.equal((await change()).progress, 'service_unstable');
      unavailable.mock.restore();
      for (const active of ['activating', 'deactivating', 'unknown']) {
        f.states.set(id, { active, enabled: true });
        const calls = f.calls.length;
        assert.equal((await change()).progress, 'service_unstable');
        assert.equal(f.calls.length, calls);
      }
      f.states.set(id, { active: 'active', enabled: false });
      f.failNextStart();
      assert.equal((await change()).progress, 'update_reverted');
      assert.deepEqual(f.states.get(id), { active: 'active', enabled: false });
      assert.equal((await change()).state, 'succeeded');
      assert.deepEqual(f.states.get(id), { active: 'active', enabled: false });
      if (kind === 'node.engine') await olderEngine(f, id);
      f.states.set(id, { active: 'inactive', enabled: true });
      assert.equal((await change()).state, 'succeeded');
      assert.deepEqual(f.states.get(id), { active: 'inactive', enabled: true });
      assert.equal(f.registry.listNodes()[0]!.desired_state, 'running');
    },
  );
}
test('completed secrets are removed, stale records do not block purge and pending operations survive startup', async (t) => {
  const f = await fixture(t);
  const ops = join(f.root, 'data/operations');
  const { readdirSync } = await import('node:fs');
  await f.perform(create(1));
  assert.deepEqual(readdirSync(ops), []);
  const { id } = (await f.nodes.list())[0]!;
  await f.perform({ kind: 'node.delete', node_id: id, confirm: id });
  writeFileSync(join(ops, 'a'.repeat(32) + '.json'), '{');
  assert.equal((await f.perform({ kind: 'node.purge', node_id: id, confirm: id })).state, 'succeeded');
  const pending = f.nodes.enqueue('owner', 'pending', create(2));
  f.jobs.update(pending.id, 'interrupted', 'result_unknown', true);
  new Nodes(f.registry, f.engines, f.jobs, {} as NodeServices);
  assert.deepEqual(readdirSync(ops), [parseOwn<OperationRef>(pending.payload).operation_id + '.json']);
});
type OperationRef = { operation_id: string };
for (const trash of [true, false])
  test('accounts and healthy probes survive an unreadable ' + (trash ? 'deleted' : 'active') + ' node', async (t) => {
    const { Accounts } = await import('../core/accounts.js');
    const { Watchdog } = await import('../core/watchdog.js');
    const f = await fixture(t);
    const accounts = new Accounts(f.registry, f.nodes, f.jobs, () => true);
    const account = accounts.create('cups', 'test');
    await f.perform(create(1));
    const { id } = (await f.nodes.list())[0]!;
    if (trash) await f.perform({ kind: 'node.delete', node_id: id, confirm: id });
    await f.perform(create(2));
    const healthy = (await f.nodes.list()).find((row) => row.id !== id)!;
    unlinkSync(join(f.root, 'data/nodes', id, 'current/settings.json'));
    const invalid = new Set<string>();
    assert.ok(accounts.list(invalid).some((profile) => profile.id === account.id));
    assert.deepEqual([...invalid], [id]);
    assert.throws(() => accounts.remove(account.id), { code: 'external_edit' });
    let now = 1000;
    const watchdog = new Watchdog(
      f.registry,
      f.jobs,
      f.nodes,
      () => [],
      f.services,
      async () => 'ok',
      async () => true,
      () => now,
    );
    try {
      await watchdog.tick();
      now += 900_000;
      await watchdog.tick();
      const [job] = f.jobs.pending('queued');
      assert.equal(job?.resource, 'node:' + healthy.id);
      await watchdog.handlers()['node.watchdog']!.run(job);
      assert.equal(watchdog.status().nodes[healthy.id]!.status, 'healthy');
    } finally {
      watchdog.close();
    }
  });
test('a concurrent reconfiguration and purge leave a portable consistent snapshot, including account links and keys', async (t) => {
  const { createBackup } = await import('../core/backup.js');
  const { setPassword, Auth } = await import('../core/auth.js');
  const { prepareRestore } = await import('../core/restore.js');
  const { execFileSync } = await import('node:child_process');
  const { readlinkSync, mkdirSync } = await import('node:fs');
  const f = await fixture(t);
  await setPassword(f.root, 'backup-password');
  await f.perform(create(1));
  const { id } = (await f.nodes.list())[0]!;
  const directory = join(f.root, 'data/nodes', id);
  const revision = currentRevision(directory);
  const key = readFileSync(join(directory, 'current/channel.key'));
  const client = readFileSync(join(directory, 'current/client.conf'));
  writeFileSync(join(directory, 'cookies.json'), 'runtime', { mode: 0o600 });
  const snapshot = createBackup(f.registry, 'test');
  f.registry.createAccount('max', 'after');
  assert.equal((await f.perform({ kind: 'node.configure', node_id: id, mode: 'l4', url: url(2) })).state, 'succeeded');
  await f.perform({ kind: 'node.delete', node_id: id, confirm: id });
  await f.perform({ kind: 'node.purge', node_id: id, confirm: id });
  const stage = join(f.root, 'stage'),
    target = join(f.root, 'new');
  mkdirSync(join(stage, 'data'), { recursive: true });
  execFileSync('tar', ['-xzf', '-', '-C', join(stage, 'data')], { input: await snapshot });
  const restored = join(stage, 'data/nodes', id);
  assert.equal(currentRevision(restored), revision);
  assert.equal(requireExists(join(restored, 'cookies.json')), false);
  const link = join(restored, 'engine');
  unlinkSync(link);
  symlinkSync(
    '/different/runtime/engines/v0.17.1/' + (architecture() === 'amd64' ? 'arm64' : 'amd64') + '/openflux',
    link,
  );
  const engines = new Engines(target, {
    releases: trusting(f.binary),
    download: async () => f.binary,
    freeBytes: () => 1e9,
  });
  await engines.install('v0.17.1');
  assert.equal(prepareRestore(stage, target, engines).nodes, 1);
  assert.equal(readlinkSync(link), join(target, 'runtime/engines/v0.17.1', architecture(), 'openflux'));
  const reg = new Registry(stage);
  try {
    assert.equal(
      reg.listAccounts().some((a) => a.name === 'after'),
      false,
    );
    assert.equal(reg.listNodes()[0]!.desired_state, 'stopped');
    assert.deepEqual(readFileSync(join(restored, 'current/channel.key')), key);
    assert.deepEqual(readFileSync(join(restored, 'current/client.conf')), client);
    assert.ok(await new Auth(reg).login('backup-password', '127.0.0.1'));
  } finally {
    reg.close();
  }
  unlinkSync(link);
  symlinkSync('/wrong/openflux', link);
  assert.throws(() => prepareRestore(stage, target, engines), /engine link/);
});
