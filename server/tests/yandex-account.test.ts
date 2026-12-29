import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry } from '../core/registry.js';
import { Engines, architecture } from '../core/engine.js';
import { Jobs, JobRunner, type StoredJob } from '../core/jobs.js';
import { Nodes } from '../core/nodes.js';
import { atomicWrite } from '../core/node-files.js';
import { YandexAccount } from '../core/yandex/account.js';
import { Session, parseCookies } from '../core/yandex/session.js';
import type { NodeServices, ServiceState } from '../core/node-services.js';
import type { JobInput, YandexJobInput } from '../../shared/models.js';
import { trusting } from './engine-fixture.js';
import { parseOwn } from '../core/json.js';
const cookie = (value: string) => '.yandex.ru\tTRUE\t/\tTRUE\t2000000000\tSession_id\t' + value + '\n';
async function fixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-account-')),
    registry = new Registry(root),
    jobs = new Jobs(registry);
  const binary = Buffer.alloc(128);
  binary.set([127, 69, 76, 70, 2, 1]);
  binary.writeUInt16LE(architecture() === 'arm64' ? 183 : 62, 18);
  const engines = new Engines(root, {
    freeBytes: () => 1e9,
    download: async () => binary,
    releases: trusting(binary),
  });
  await engines.install('v0.17.1');
  const states = new Map<string, ServiceState>(),
    calls: string[] = [];
  let failStop = false,
    uid = '123',
    login = 'test',
    resourceCalls = 0;
  const services: NodeServices = {
    async control(action, id) {
      calls.push(action + ':' + id);
      if (action === 'stop' && failStop) throw Error('SECRET');
      states.set(id, {
        active: action === 'stop' ? 'inactive' : 'active',
        enabled: action === 'start' ? true : action === 'stop' ? false : (states.get(id)?.enabled ?? false),
      });
    },
    async states(ids) {
      return Object.fromEntries(ids.map((id) => [id, states.get(id) ?? { active: 'inactive', enabled: false }]));
    },
    async health() {
      return { running: true, connected: true, bytes_in: 0, bytes_out: 0 };
    },
  };
  const nodes = new Nodes(registry, engines, jobs, services, 10, ['v0.17.1', 'v0.18.0']);
  const factory = (text?: string) => {
    const s = new Session(text ? parseCookies(text) : undefined);
    s.diskConfig = async () => ({ userCurrent: { uid, login, name: 'Test', auth: true }, skExternal: 'SECRET' });
    s.request = async () => '';
    s.json = async (url) => {
      if (url.endsWith('/users/me')) return { uid, login };
      resourceCalls++;
      throw Error('NETWORK-SECRET');
    };
    return s;
  };
  let revoked = 0;
  const account = new YandexAccount(registry, nodes, jobs, services, factory, async () => {
    revoked++;
    return true;
  });
  nodes.requireYandexSession = () => {
    account.assertAvailable();
    account.require();
  };
  const handlers = { ...nodes.handlers(), ...account.handlers() };
  let seq = 0;
  const drain = async (job: StoredJob) => {
    const runner = new JobRunner(jobs, handlers, () => true);
    runner.wake();
    await new Promise((r) => setTimeout(r, 5));
    await runner.stop();
    return jobs.get('owner', job.id);
  };
  const perform = async (input: JobInput) =>
    drain(
      input.kind.startsWith('yandex.')
        ? account.enqueue('owner', 'key-' + ++seq, input as YandexJobInput)
        : nodes.enqueue('owner', 'key-' + ++seq, input as Parameters<Nodes['enqueue']>[2]),
    );
  t.after(() => {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    registry,
    jobs,
    nodes,
    account,
    factory,
    states,
    calls,
    services,
    perform,
    drain,
    handlers,
    setFailStop: (v: boolean) => {
      failStop = v;
    },
    setUser: (id: string) => {
      uid = id;
      login = 'other';
    },
    resourceCalls: () => resourceCalls,
    revoked: () => revoked,
  };
}
test('shared account updates two Volga receivers, preserves stopped nodes and leaves Telemost running', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.perform({ kind: 'yandex.upload', cookies: cookie('SECRET-OLD') })).state, 'succeeded');
  for (let n = 0; n < 3; n++)
    assert.equal(
      (
        await f.perform({
          kind: 'node.create',
          name: 'volga' + n,
          transport: 'vyandex',
          url: 'https://docs.yandex.ru/edit/d/document-' + n,
          mode: 'l3',
          start: n < 2,
          account_id: 'yandex',
        })
      ).state,
      'succeeded',
    );
  await f.perform({
    kind: 'node.create',
    name: 'meeting',
    transport: 'telemost',
    url: 'https://telemost.yandex.ru/j/12345678901234',
    mode: 'l3',
    start: true,
    account_id: 'yandex',
  });
  const nodes = await f.nodes.list();
  f.calls.length = 0;
  assert.equal((await f.perform({ kind: 'yandex.upload', cookies: cookie('SECRET-NEW') })).state, 'succeeded');
  assert.equal(f.calls.filter((c) => c.startsWith('stop')).length, 2);
  assert.equal(f.calls.filter((c) => c.startsWith('start')).length, 2);
  assert.equal(f.states.get(nodes.find((n) => n.name === 'volga2')!.id)?.active, undefined);
  for (const n of nodes) {
    assert.ok(!existsSync(join(f.root, 'data/nodes', n.id, 'current/yandex-cookies.txt')));
    assert.equal(readFileSync(join(f.root, 'data/nodes', n.id, 'current/account-id'), 'utf8'), 'yandex\n');
  }
  assert.equal(statSync(join(f.account.directory, 'cookies.txt')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(f.registry.layout.database).includes(Buffer.from('SECRET-NEW')));
  assert.ok(!JSON.stringify(f.account.status()).includes('SECRET'));
});
test('account job locks node changes; queued cancellation deletes private upload; wrong identity has no effects', async (t) => {
  const f = await fixture(t);
  const upload = f.account.enqueue('owner', 'upload-key', { kind: 'yandex.upload', cookies: cookie('SECRET') });
  assert.throws(
    () =>
      f.nodes.enqueue('owner', 'node-key', {
        kind: 'node.create',
        name: 'test',
        account_id: 'yandex',
        transport: 'telemost',
        url: 'https://telemost.yandex.ru/j/12345678901234',
        mode: 'l3',
        start: false,
      }),
    /аккаунта/,
  );
  const runner = new JobRunner(f.jobs, f.handlers, () => false);
  runner.wake();
  await new Promise((r) => setTimeout(r, 5));
  await runner.stop();
  const op = parseOwn<{ operation_id: string }>(upload.payload).operation_id;
  assert.ok(!readFileSync(join(f.account.directory, 'operations', op + '.json'), 'utf8').includes('SECRET'));
  f.account.settings('expected');
  assert.equal((await f.perform({ kind: 'yandex.upload', cookies: cookie('SECRET') })).state, 'failed');
  assert.equal(f.calls.length, 0);
  assert.equal(f.account.status().signed_in, false);
});
test('logout stops linked nodes, erases shared and cached cookies and revokes only current session', async (t) => {
  const f = await fixture(t);
  await f.perform({ kind: 'yandex.upload', cookies: cookie('SECRET') });
  await f.perform({
    kind: 'node.create',
    name: 'volga',
    transport: 'vyandex',
    url: 'https://docs.yandex.ru/edit/d/document-1',
    mode: 'l3',
    start: true,
    account_id: 'yandex',
  });
  const n = (await f.nodes.list())[0]!;
  atomicWrite(join(f.root, 'data/nodes', n.id, 'cookies.json'), 'SECRET');
  assert.equal((await f.perform({ kind: 'yandex.logout' })).state, 'succeeded');
  assert.equal(f.revoked(), 1);
  assert.equal(f.account.status().signed_in, false);
  assert.equal(f.account.status().remote_logout, 'revoked');
  assert.equal(existsSync(join(f.account.directory, 'cookies.txt')), false);
  assert.equal(existsSync(join(f.root, 'data/nodes', n.id, 'cookies.json')), false);
  assert.equal(f.states.get(n.id)?.enabled, false);
  assert.throws(() => f.nodes.enqueue('owner', 'start-after-logout', { kind: 'node.start', node_id: n.id }));
  f.setUser('456');
  assert.equal((await f.perform({ kind: 'yandex.upload', cookies: cookie('OTHER') })).state, 'failed');
});
test('failed logout retains cookies until stop confirmed, crash recovery never restarts disabled nodes', async (t) => {
  const f = await fixture(t);
  await f.perform({ kind: 'yandex.upload', cookies: cookie('SECRET') });
  await f.perform({
    kind: 'node.create',
    name: 'volga',
    transport: 'vyandex',
    url: 'https://docs.yandex.ru/edit/d/document-1',
    mode: 'l3',
    start: true,
    account_id: 'yandex',
  });
  f.setFailStop(true);
  const failed = await f.perform({ kind: 'yandex.logout' });
  assert.equal(failed.state, 'interrupted');
  assert.equal(failed.holds_lock, 1);
  assert.equal(f.revoked(), 0);
  assert.equal(existsSync(join(f.account.directory, 'cookies.txt')), true);
  f.setFailStop(false);
  await f.account.acknowledge('owner', failed.id);
  assert.equal(f.account.status().remote_logout, 'unconfirmed');
  assert.equal(existsSync(join(f.account.directory, 'cookies.txt')), false);
  assert.equal((await f.nodes.list())[0]!.desired_state, 'stopped');
});
test('uncertain external creation is owner-scoped and never retried by restart or request replay', async (t) => {
  const f = await fixture(t);
  await f.perform({ kind: 'yandex.upload', cookies: cookie('SECRET') });
  const input = { kind: 'yandex.resource', transport: 'telemost', name: 'test' } as const;
  const job = f.account.enqueue('owner', 'create-resource-key', input);
  const result = await f.drain(job);
  assert.equal(result.state, 'interrupted');
  assert.equal(f.resourceCalls(), 1);
  assert.equal(f.account.enqueue('owner', 'create-resource-key', input).id, job.id);
  assert.throws(() => f.account.result('other', job.id));
  const runner = new JobRunner(f.jobs, f.handlers, () => true);
  await runner.recover();
  await runner.stop();
  assert.equal(f.resourceCalls(), 1);
  assert.equal(f.account.result('owner', job.id).step, 'creating_resource');
  assert.ok(!JSON.stringify(f.jobs.list('owner')).includes('SECRET'));
  await f.account.acknowledge('owner', job.id);
  assert.equal(f.account.status().blocked, false);
  assert.equal(f.resourceCalls(), 1);
});

test('shared refresh preserves disabled autostart of a manually running receiver', async (t) => {
  const f = await fixture(t);
  await f.perform({ kind: 'yandex.upload', cookies: cookie('SECRET') });
  await f.perform({
    kind: 'node.create',
    name: 'manual',
    transport: 'vyandex',
    url: 'https://docs.yandex.ru/edit/d/document-manual',
    mode: 'l3',
    start: true,
    account_id: 'yandex',
  });
  const id = (await f.nodes.list())[0]!.id;
  f.states.set(id, { active: 'active', enabled: false });
  assert.equal((await f.perform({ kind: 'yandex.refresh' })).state, 'succeeded');
  assert.deepEqual(f.states.get(id), { active: 'active', enabled: false });
  assert.ok(f.calls.includes('restart:' + id));
});

test('resource identity failure is safe to retry and reports a sanitized error without a lock', async (t) => {
  const f = await fixture(t);
  await f.perform({ kind: 'yandex.upload', cookies: cookie('SECRET') });
  f.account.settings('different');
  const job = await f.perform({ kind: 'yandex.resource', transport: 'telemost', name: 'test' });
  assert.equal(job.state, 'failed');
  assert.equal(job.holds_lock, 0);
  assert.equal(job.progress, 'resource_preflight_failed');
  assert.equal(f.resourceCalls(), 0);
  assert.ok(f.account.result('owner', job.id).error);
  assert.ok(!JSON.stringify(f.account.result('owner', job.id)).includes('SECRET'));
});

test('Yandex refresh, logout, job locks and recovery are scoped to the selected account', async (t) => {
  const f = await fixture(t);
  await f.perform({ kind: 'yandex.upload', cookies: cookie('first') });
  await f.perform({
    kind: 'node.create',
    name: 'first',
    transport: 'vyandex',
    url: 'https://docs.yandex.ru/edit/d/document-first',
    mode: 'l4',
    start: true,
    account_id: 'yandex',
  });
  const id = f.registry.createAccount('yandex', 'Второй').id;
  const second = new YandexAccount(f.registry, f.nodes, f.jobs, f.services, f.factory, async () => true, id);
  f.nodes.requireYandexSession = (accountId) => (accountId === id ? second : f.account).require();
  f.setUser('456');
  const dispatch = async (job: StoredJob) => {
    const runner = new JobRunner(f.jobs, { ...f.nodes.handlers(), ...second.handlers() }, () => true);
    runner.wake();
    await new Promise((r) => setTimeout(r, 5));
    await runner.stop();
    return f.jobs.get('owner', job.id);
  };
  await dispatch(second.enqueue('owner', 'second-upload', { kind: 'yandex.upload', cookies: cookie('second') }));
  const created = await f.perform({
    kind: 'node.create',
    name: 'second',
    transport: 'vyandex',
    url: 'https://docs.yandex.ru/edit/d/document-second',
    mode: 'l4',
    start: true,
    account_id: id,
  });
  const node = parseOwn<{ node_id: string }>(created.payload).node_id;
  const first = f.account.status().nodes[0]!;
  assert.deepEqual(second.status().nodes, [node]);
  assert.equal(readFileSync(join(f.root, 'data/nodes', node, 'current/account-id'), 'utf8'), id + '\n');
  f.calls.length = 0;
  const refresh = second.enqueue('owner', 'refresh-second', { kind: 'yandex.refresh' });
  assert.equal(f.jobs.list('owner').find((job) => job.id === refresh.id)?.account_id, id);
  assert.throws(() => f.account.result('owner', refresh.id));
  assert.equal((await dispatch(refresh)).state, 'succeeded');
  assert.deepEqual(f.calls, ['stop:' + node, 'start:' + node]);
  const preserved = readFileSync(join(second.directory, 'cookies.txt'));
  f.calls.length = 0;
  const logout = f.account.enqueue('owner', 'logout-first', { kind: 'yandex.logout' });
  assert.throws(() => f.nodes.enqueue('owner', 'busy-first', { kind: 'node.start', node_id: first }));
  const otherJob = f.nodes.enqueue('owner', 'independent', { kind: 'node.stop', node_id: node });
  // Cancel this still-queued manual stop so only logout's own effects are observed.
  f.jobs.update(otherJob.id, 'interrupted', 'session_expired', false);
  assert.equal((await f.drain(logout)).state, 'succeeded');
  assert.deepEqual(f.calls, ['stop:' + first]);
  assert.equal(f.states.get(node)?.active, 'active');
  assert.deepEqual(readFileSync(join(second.directory, 'cookies.txt')), preserved);

  const interrupted = second.enqueue('owner', 'recover-second', { kind: 'yandex.refresh' });
  f.jobs.update(interrupted.id, 'running', 'working', true);
  const { Accounts } = await import('../core/accounts.js');
  const manager = new Accounts(f.registry, f.nodes, f.jobs, () => true);
  const recovery = new JobRunner(f.jobs, manager.handlers(), () => true);
  await recovery.recover();
  await recovery.stop();
  manager.close();
  assert.equal(f.jobs.get('owner', interrupted.id).holds_lock, 0);
  assert.equal(f.states.get(node)?.active, 'active');
  assert.deepEqual(readFileSync(join(second.directory, 'cookies.txt')), preserved);
});

test('duplicate can use a different Yandex profile or independent Volga cookies', async (t) => {
  const f = await fixture(t);
  await f.perform({ kind: 'yandex.upload', cookies: cookie('first') });
  const source = await f.perform({
    kind: 'node.create',
    name: 'Источник',
    transport: 'vyandex',
    url: 'https://docs.yandex.ru/edit/d/document-source',
    mode: 'l4',
    start: false,
    account_id: 'yandex',
  });
  const sourceId = parseOwn<{ node_id: string }>(source.payload).node_id;
  const other = f.registry.createAccount('yandex', 'Другой').id;
  const verified: string[] = [];
  f.nodes.requireYandexSession = (id) => {
    verified.push(id);
  };
  const copy = {
    kind: 'node.duplicate',
    source_id: sourceId,
    name: 'Копия',
    url: 'https://docs.yandex.ru/edit/d/document-copy',
    start: false,
  } as const;
  const bound = await f.perform({ ...copy, account_id: other });
  assert.equal(bound.state, 'succeeded');
  assert.deepEqual(verified, [other]);
  assert.equal((await f.nodes.detail(parseOwn<{ node_id: string }>(bound.payload).node_id)).settings.account_id, other);
  assert.equal((await f.nodes.detail(sourceId)).settings.account_id, 'yandex');
  const manual = { ...copy, account_id: null, url: 'https://docs.yandex.ru/edit/d/document-manual' };
  assert.throws(() => f.nodes.enqueue('owner', 'missing-copy-cookies', manual));
  const standalone = await f.perform({ ...manual, cookies: cookie('manual') });
  assert.equal(standalone.state, 'succeeded');
  const detail = await f.nodes.detail(parseOwn<{ node_id: string }>(standalone.payload).node_id);
  assert.equal(detail.settings.account_id, undefined);
  assert.equal(detail.cookies_present, true);
});
