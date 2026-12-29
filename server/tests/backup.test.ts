import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildApp } from '../app.js';
import { Registry } from '../core/registry.js';
import { Jobs } from '../core/jobs.js';
import { createBackup } from '../core/backup.js';
import { Auth, setPassword } from '../core/auth.js';
import type { ApiErrorBody, PanelSession } from './api-types.js';

const headers = { host: 'localhost', 'x-panel': '1', origin: 'http://localhost', 'content-type': 'application/json' };
const password = 'test-panel-password';

function installation(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-backup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function unpack(archive: Buffer) {
  const target = mkdtempSync(join(tmpdir(), 'openflux-backup-out-'));
  execFileSync('tar', ['-xzf', '-', '-C', target], { input: archive });
  const files = execFileSync('tar', ['-tzf', '-'], { input: archive }).toString().trim().split('\n');
  return { target, files };
}

test('backup holds a SQLite snapshot, password hash, accounts and nodes, but no engines or probes', async (t) => {
  const root = installation(t);
  await setPassword(root, password);
  const registry = new Registry(root);
  t.after(() => registry.close());
  const node = registry.createNode('Дом', 'boards');
  const nodeDir = registry.layout.nodeDirectory(node);
  mkdirSync(join(nodeDir, 'revisions/r1'), { recursive: true });
  writeFileSync(join(nodeDir, 'revisions/r1/channel.key'), 'KEY');
  symlinkSync('/opt/engines/openflux', join(nodeDir, 'engine'));
  mkdirSync(join(registry.layout.data, 'watchdog/probes/abc'), { recursive: true });
  writeFileSync(join(registry.layout.data, 'watchdog/state.json'), '{}');
  writeFileSync(join(registry.layout.backups, 'old.tgz'), 'OLD');

  const { target, files } = unpack(await createBackup(registry, 'a'.repeat(40), new Date('2026-12-04T10:00:00Z')));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  assert.deepEqual(JSON.parse(readFileSync(join(target, 'backup.json'), 'utf8')), {
    format: 1,
    created_at: '2026-12-04T10:00:00.000Z',
    revision: 'a'.repeat(40),
  });
  const snapshot = new DatabaseSync(join(target, 'panel.sqlite3'), { readOnly: true });
  assert.equal((snapshot.prepare('SELECT name FROM nodes WHERE id=?').get(node) as { name: string }).name, 'Дом');
  snapshot.close();
  assert.equal(readFileSync(join(target, `nodes/${node}/revisions/r1/channel.key`), 'utf8'), 'KEY');
  assert.ok(files.includes('password.json'));
  assert.ok(files.includes('watchdog/state.json'));
  // The engine link is kept as a link, not as a copy of the binary.
  assert.ok(
    execFileSync('ls', ['-l', join(target, `nodes/${node}/engine`)])
      .toString()
      .startsWith('l'),
  );
  assert.ok(!files.some((f) => f.includes('probes') || f.startsWith('backups')));
  // The staging directory is removed.
  assert.ok(!execFileSync('ls', ['-a', registry.layout.data]).toString().includes('.backup-'));
});

test('an archive unpacked into an empty data directory is a working installation', async (t) => {
  const source = installation(t);
  await setPassword(source, password);
  const registry = new Registry(source);
  const node = registry.createNode('Дача', 'telemost');
  const archive = await createBackup(registry, 'dev');
  registry.close();

  const restored = installation(t);
  mkdirSync(join(restored, 'data'), { mode: 0o700 });
  execFileSync('tar', ['-xzf', '-', '-C', join(restored, 'data')], { input: archive });
  const reopened = new Registry(restored);
  t.after(() => reopened.close());
  assert.deepEqual(
    reopened.listNodes().map((n) => [n.id, n.name]),
    [[node, 'Дача']],
  );
  assert.ok(await new Auth(reopened).login(password, '127.0.0.1'));
});

test('backup waits for running jobs', async (t) => {
  const registry = new Registry(installation(t));
  t.after(() => registry.close());
  const jobs = new Jobs(registry);
  const job = jobs.enqueue('owner', 'key', 'request', () => ({
    kind: 'node.stop',
    resource: 'system:l3',
    payload: {},
  }));
  await assert.rejects(createBackup(registry, 'dev'), { status: 409, code: 'jobs_running' });
  jobs.update(job.id, 'interrupted', 'result_unknown', true);
  await assert.rejects(createBackup(registry, 'dev'), { status: 409, code: 'backup_blocked' });
});

test('backup download needs a session, CSRF and the password', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-backup-'));
  await setPassword(root, password);
  const app = await buildApp({ installation: root });
  // The app must close before its directory is removed.
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const login = await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!,
    csrf = login.json<PanelSession>().csrf!;
  const post = (body: object, extra: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/api/backup', headers: { ...headers, ...extra }, payload: body });

  assert.equal((await post({ password })).statusCode, 401);
  assert.equal((await post({ password }, { cookie })).statusCode, 403);
  const wrong = await post({ password: 'wrong' }, { cookie, 'x-csrf-token': csrf });
  assert.deepEqual([wrong.statusCode, wrong.json<ApiErrorBody>().code], [403, 'invalid_password']);
  const ok = await post({ password }, { cookie, 'x-csrf-token': csrf });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['content-type'], 'application/gzip');
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.match(
    String(ok.headers['content-disposition']),
    /^attachment; filename="openflux-panel-backup-\d{8}-\d{4}\.tar\.gz"$/,
  );
  const { target, files } = unpack(ok.rawPayload);
  rmSync(target, { recursive: true, force: true });
  assert.ok(files.includes('panel.sqlite3') && files.includes('password.json'));
});
test('TCP download survives slow compression and disconnecting a client leaves the panel healthy', async (t) => {
  const root = installation(t);
  await setPassword(root, password);
  const oldPath = process.env.PATH!;
  writeFileSync(join(root, 'tar'), '#!/bin/sh\nsleep 16\nexec /usr/bin/tar "$@"\n', { mode: 0o700 });
  process.env.PATH = root + ':' + oldPath;
  const app = await buildApp({ installation: root }).finally(() => {
    process.env.PATH = oldPath;
  });
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const options = {
      method: 'POST',
      headers: { origin, 'x-panel': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    };
    const login = await fetch(origin + '/api/login', options);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const csrf = ((await login.json()) as PanelSession).csrf!;
    const download = (signal?: AbortSignal) =>
      fetch(origin + '/api/backup', {
        ...options,
        headers: { ...options.headers, cookie, 'x-csrf-token': csrf },
        signal: signal ?? null,
      });
    const start = Date.now();
    await assert.rejects(download(AbortSignal.timeout(800)), { name: 'TimeoutError' });
    const response = await download();
    assert.equal(response.status, 200);
    const { target, files } = unpack(Buffer.from(await response.arrayBuffer()));
    rmSync(target, { recursive: true, force: true });
    assert.ok(files.includes('panel.sqlite3'));
    assert.ok(Date.now() - start >= 16000);
    assert.equal((await fetch(origin + '/api/health')).status, 200);
  } finally {
    await app.close();
  }
});
