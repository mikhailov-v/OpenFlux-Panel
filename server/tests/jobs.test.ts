import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import EventEmitter from 'node:events';
import { Registry } from '../core/registry.js';
import { Jobs, JobRunner, MAX_STORED_JOBS, type JobHandler } from '../core/jobs.js';
import { WATCHDOG_OWNER } from '../core/watchdog.js';
import { acquirePanelLock } from '../core/process-lock.js';
import { buildApp } from '../app.js';
import { setPassword } from '../core/auth.js';
const owner = 'owner-a';
function fixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-jobs-'));
  const registry = new Registry(root);
  t.after(() => {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, registry, jobs: new Jobs(registry) };
}
const definition = (resource = 'node:a') => ({ kind: 'operation', resource, payload: {} });
test('persistent resource locks, request replay and ownership survive reopen', async (t) => {
  const { root, jobs } = fixture(t);
  const a = jobs.enqueue(owner, 'key-a', 'request', () => definition());
  assert.equal(
    jobs.enqueue(owner, 'key-a', 'request', () => {
      throw Error('must not create twice');
    }).id,
    a.id,
  );
  assert.throws(() => jobs.enqueue(owner, 'key-a', 'different', () => definition()), /ключ/);
  assert.throws(() => jobs.enqueue('owner-b', 'key-b', 'request', () => definition()), /незавершённое/);
  assert.throws(() => jobs.get('owner-b', a.id), /не найдено/);
  const reopened = new Registry(root);
  const other = new Jobs(reopened);
  try {
    assert.equal(other.get(owner, a.id).state, 'queued');
    assert.throws(() => other.enqueue('owner-b', 'key-b', 'request', () => definition()), /незавершённое/);
    jobs.update(a.id, 'failed', 'operation_failed');
    assert.ok(other.enqueue('owner-b', 'key-b', 'request', () => definition()).id);
  } finally {
    reopened.close();
  }
});
test('runner serializes tasks, rejects expired owners and never persists raw failure text', async (t) => {
  const { jobs, root } = fixture(t);
  let running = 0,
    max = 0,
    calls = 0;
  const handler: JobHandler = {
    uncertain: false,
    reconcile: async () => false,
    run: async () => {
      calls++;
      running++;
      max = Math.max(max, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running--;
      throw Error('PRIVATE-TOKEN');
    },
  };
  const a = jobs.enqueue(owner, 'a', 'a', () => definition('node:a'));
  const b = jobs.enqueue(owner, 'b', 'b', () => definition('node:b'));
  const expired = jobs.enqueue('expired', 'c', 'c', () => definition('node:c'));
  const runner = new JobRunner(jobs, { operation: handler }, (value) => value === owner);
  runner.wake();
  for (let i = 0; i < 100 && [a, b].some((job) => ['queued', 'running'].includes(jobs.get(owner, job.id).state)); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  await runner.stop();
  assert.equal(max, 1);
  assert.equal(calls, 2);
  assert.equal(jobs.get(owner, a.id).state, 'failed');
  // Stop may leave a queued task; the next runner applies session expiry before execution.
  const resumed = new JobRunner(jobs, { operation: handler }, (value) => value === owner);
  resumed.wake();
  await resumed.stop();
  assert.equal(jobs.get('expired', expired.id).state, 'interrupted');
  assert.ok(!readFileSync(join(root, 'data/panel.sqlite3')).includes(Buffer.from('PRIVATE-TOKEN')));
});
test('a month of watchdog probes on several nodes never blocks user jobs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-jobs-'));
  const registry = new Registry(root);
  t.after(() => {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  let now = Date.parse('2026-11-20T00:00:00Z');
  const jobs = new Jobs(registry, () => now);
  const count = () =>
    registry.transaction((db) => (db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }).n);
  const user = jobs.enqueue(owner, 'user-before', 'request', () => definition('node:user'));
  jobs.update(user.id, 'succeeded', 'complete');
  // Three healthy nodes, one probe each per 15 minutes, for 31 days.
  for (let probe = 0; probe < 3 * 96 * 31; probe++) {
    now += 5 * 60000;
    const job = jobs.enqueue(WATCHDOG_OWNER, 'probe-' + probe, 'probe', () => definition('node:' + 'abc'[probe % 3]));
    jobs.update(job.id, 'succeeded', 'complete');
  }
  assert.ok(count() <= 3 * 96 + 1, 'only the last day of successful probes is kept');
  assert.ok(jobs.enqueue(owner, 'user-after', 'request', () => definition('node:user')).id);
  assert.throws(() => jobs.get(owner, user.id), /не найдено/, 'user jobs still expire after 30 days');
});
test('overflow evicts the oldest completed jobs and never unresolved ones', (t) => {
  const { registry, jobs } = fixture(t);
  const locked = jobs.enqueue(owner, 'locked', 'request', () => definition('node:locked'));
  registry.transaction((db) => {
    const insert = db.prepare(
      "INSERT INTO jobs VALUES (?,?,?,'h','operation','node:old','{}','failed','operation_failed',0,?,?)",
    );
    for (let i = 0; i < MAX_STORED_JOBS; i++) {
      const at = new Date(Date.now() - (MAX_STORED_JOBS - i) * 1000).toISOString();
      insert.run('f' + String(i).padStart(31, '0'), owner, 'old-' + i, at, at);
    }
  });
  const fresh = jobs.enqueue(owner, 'fresh', 'request', () => definition('node:fresh'));
  const total = registry.transaction((db) => (db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }).n);
  assert.equal(total, MAX_STORED_JOBS);
  assert.equal(jobs.get(owner, locked.id).holds_lock, 1);
  assert.ok(jobs.get(owner, fresh.id));
  assert.throws(() => jobs.get(owner, 'f' + '0'.repeat(31)), /не найдено/, 'the oldest completed job is evicted');
});
test('unknown external result stays interrupted and locked; verified effect is reconciled', async (t) => {
  const { jobs } = fixture(t);
  let calls = 0;
  const a = jobs.enqueue(owner, 'a', 'a', () => definition('account:a'));
  const b = jobs.enqueue(owner, 'b', 'b', () => ({ kind: 'known', resource: 'node:b', payload: {} }));
  jobs.update(a.id, 'running', 'working', true);
  jobs.update(b.id, 'running', 'working', true);
  const runner = new JobRunner(
    jobs,
    {
      operation: {
        uncertain: true,
        run: async () => {
          calls++;
        },
        reconcile: async () => false,
      },
      known: {
        uncertain: false,
        run: async () => {
          calls++;
        },
        reconcile: async () => true,
      },
    },
    () => true,
  );
  await runner.recover();
  runner.wake();
  await runner.stop();
  assert.equal(calls, 0);
  assert.equal(jobs.get(owner, a.id).state, 'interrupted');
  assert.equal(jobs.get(owner, a.id).holds_lock, 1);
  assert.throws(() => jobs.enqueue(owner, 'c', 'c', () => definition('account:a')), /незавершённое/);
  assert.equal(jobs.get(owner, b.id).state, 'succeeded');
  assert.equal(jobs.get(owner, b.id).progress, 'reconciled');
});
test('SIGKILL during an external effect never repeats it on recovery', { timeout: 15000 }, async (t) => {
  const { root, jobs } = fixture(t);
  const registryUrl = new URL('../core/registry.js', import.meta.url).href;
  const jobsUrl = new URL('../core/jobs.js', import.meta.url).href;
  const lockUrl = new URL('../core/process-lock.js', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { Registry } from ${JSON.stringify(registryUrl)};
    import { Jobs,JobRunner } from ${JSON.stringify(jobsUrl)};
    import { acquirePanelLock } from ${JSON.stringify(lockUrl)};
    import { writeFileSync } from 'node:fs';
    acquirePanelLock(process.argv[1]);
    const jobs=new Jobs(new Registry(process.argv[1]));
    jobs.enqueue('owner-a','crash','request',()=>({kind:'operation',resource:'account:crash',payload:{}}));
    const runner=new JobRunner(jobs,{operation:{uncertain:true,reconcile:async()=>false,run:async()=>{
      writeFileSync(process.argv[1]+'/effect','created');console.log('effect');await new Promise(()=>setInterval(()=>{},1000));
    }}},()=>true);runner.wake();
  `,
      root,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  t.after(() => {
    child.kill('SIGKILL');
  });
  const closed = EventEmitter.once(child, 'close');
  await EventEmitter.once(child.stdout, 'data');
  child.kill('SIGKILL');
  await closed;
  assert.equal(readFileSync(join(root, 'effect'), 'utf8'), 'created');
  const release = acquirePanelLock(root);
  assert.throws(() => acquirePanelLock(root));
  release();
  let called = false;
  const runner = new JobRunner(
    jobs,
    {
      operation: {
        uncertain: true,
        run: async () => {
          called = true;
        },
        reconcile: async () => false,
      },
    },
    () => true,
  );
  await runner.recover();
  runner.wake();
  await runner.stop();
  assert.equal(called, false);
  assert.equal(jobs.list(owner)[0]!.state, 'interrupted');
});
test('SQLite contention does not block HTTP health in the main thread', { timeout: 15000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-contention-'));
  await setPassword(root, 'test-password');
  const app = await buildApp({ installation: root });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    headers: { host: 'localhost', 'x-panel': '1' },
    payload: { password: 'test-password' },
  });
  assert.equal(login.statusCode, 200);
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  assert.throws(() => acquirePanelLock(root));
  const registryUrl = new URL('../core/registry.js', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { Registry } from ${JSON.stringify(registryUrl)};
    const registry=new Registry(process.argv[1]);
    registry.transaction(()=>{console.log('locked');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1500);});registry.close();
  `,
      root,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  t.after(() => {
    child.kill('SIGKILL');
  });
  const closed = EventEmitter.once(child, 'close');
  await EventEmitter.once(child.stdout, 'data');
  let completed = false;
  const waiting = app.inject({ url: '/api/nodes', headers: { host: 'localhost', cookie } }).then((response) => {
    completed = true;
    return response;
  });
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(completed, false);
  const start = performance.now();
  const health = await app.inject({ url: '/api/health', headers: { host: 'localhost' } });
  assert.equal(health.statusCode, 200);
  assert.ok(performance.now() - start < 500);
  await closed;
  assert.equal((await waiting).statusCode, 200);
});
