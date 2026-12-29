import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Backend } from '../backend.js';
import { setPassword } from '../core/auth.js';
import { ApiError } from '../core/errors.js';

const password = 'test-panel-password';

async function fixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-backend-'));
  await setPassword(root, password);
  const backend = new Backend(root);
  t.after(async () => {
    await backend.close();
    rmSync(root, { recursive: true, force: true });
  });
  await backend.ready;
  return backend;
}

/** The ApiError code a call fails with. */
async function failure(call: Promise<unknown>) {
  const error = await call.then(
    () => assert.fail('call succeeded'),
    (error: unknown) => error,
  );
  assert.ok(error instanceof ApiError);
  return `${error.status} ${error.code}`;
}

test('worker resolves sessions and serves only the API methods to their owners', async (t) => {
  const backend = await fixture(t);
  assert.deepEqual(await backend.session(undefined), { logged_in: false, password_set: true });
  assert.equal(await failure(backend.call('version', undefined)), '401 login_required');
  assert.equal(await failure(backend.call('version', 'f'.repeat(64))), '401 login_required');

  const { token, csrf } = await backend.login(password, '127.0.0.1', undefined);
  const session = await backend.session(token);
  assert.equal(session.logged_in, true);
  assert.equal(session.csrf, csrf);
  assert.equal(typeof (await backend.call('version', token)).version, 'string');

  // Names come from the HTTP process; only the table's own methods may run, never inherited ones.
  const untyped = backend as unknown as { call(method: string, token: string): Promise<unknown> };
  for (const method of ['missing', 'constructor', 'toString', '__proto__', 'hasOwnProperty'])
    assert.equal(await failure(untyped.call(method, token)), '404 not_found', method);

  // A second login from the same browser replaces its session.
  const next = await backend.login(password, '127.0.0.1', token);
  assert.equal((await backend.session(token)).logged_in, false);
  assert.equal((await backend.session(next.token)).logged_in, true);
  assert.deepEqual(await backend.call('logout', next.token), { ok: true });
  assert.equal((await backend.session(next.token)).logged_in, false);
});

test('a closed backend rejects calls instead of hanging', async (t) => {
  const backend = await fixture(t);
  await backend.close();
  assert.equal(backend.healthy, false);
  assert.equal(await failure(backend.session(undefined)), '503 backend_busy');
});

test('a failed engine job reports why it failed', async (t) => {
  const backend = await fixture(t);
  const { token } = await backend.login(password, '127.0.0.1', undefined);
  const queued = await backend.call('enqueue', token, 'install-unpinned-engine', {
    kind: 'engine.install',
    version: 'v9.9.9',
  });
  let job = queued;
  for (let i = 0; i < 100 && ['queued', 'running'].includes(job.state); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    job = await backend.call('job', token, queued.id);
  }
  assert.deepEqual([job.state, job.progress], ['failed', 'version_unverified']);
});

/** Ignore session calls, delay slow calls, and block the entire worker on hang. */
function stubWorker(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-backend-stub-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'worker.mjs');
  writeFileSync(
    file,
    `import { parentPort } from 'node:worker_threads';
    parentPort.on('message', async (request) => {
      if (request.method === 'hang') for (;;);
      if (request.method === 'session') return;
      if (request.method === 'slow') await new Promise((resolve) => setTimeout(resolve, 500));
      parentPort.postMessage({ id: request.id, value: null });
    });
    parentPort.postMessage({ ready: true });`,
  );
  return pathToFileURL(file);
}

test('a worker that stops answering fails the backend; a slow call does not', async (t) => {
  const worker = stubWorker(t);
  let failures = 0;
  const backend = new Backend('unused', () => failures++, { worker, liveness: { interval: 20, timeout: 200 } });
  t.after(() => backend.close());
  await backend.ready;
  const untyped = backend as unknown as { call(method: string, token: string | undefined): Promise<unknown> };

  assert.equal(await untyped.call('slow', undefined), null);
  assert.deepEqual([backend.healthy, failures], [true, 0]);

  assert.equal(await failure(untyped.call('hang', undefined)), '503 backend_unavailable');
  assert.deepEqual([backend.healthy, failures], [false, 1]);
});

test('unanswered calls expire even with working pings and release all 128 slots', async (t) => {
  const backend = new Backend('unused', undefined, {
    worker: stubWorker(t),
    liveness: { interval: 10, timeout: 200 },
    replyTimeout: 350,
  });
  t.after(() => backend.close());
  await backend.ready;
  const pending = Array.from({ length: 128 }, () => failure(backend.session(undefined)));
  assert.equal(backend.healthy, false);
  assert.equal(await failure(backend.session(undefined)), '503 backend_busy');
  assert.deepEqual(await Promise.all(pending), Array<string>(128).fill('504 backend_timeout'));
  assert.equal(backend.healthy, true);
  assert.equal(await backend.call('version', undefined), null);
});
