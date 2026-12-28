import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ANNOUNCEMENT_URL, PanelUpdates, newerVersion } from '../core/panel-updates.js';
import { PanelInstaller } from '../core/panel-installer.js';
import { buildApp } from '../app.js';
import { setPassword } from '../core/auth.js';
import type { PanelSession, PanelUpdateStatus } from '../../shared/models.js';

const HOUR = 3_600_000;
const announce = (version: string, extra: object = {}) =>
  Response.json({ version, date: '2026-12-15', notes: 'Что нового', ...extra });

function fixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-updates-'));
  let now = 1_000_000_000;
  const calls: Headers[] = [];
  let reply: () => Response = () => announce('0.4.0');
  const request = (async (url: string, init?: RequestInit) => {
    assert.equal(url, ANNOUNCEMENT_URL);
    calls.push(new Headers(init?.headers));
    return reply();
  }) as typeof fetch;
  const open = () =>
    new PanelUpdates(
      root,
      request,
      () => now,
      () => '0.3.0',
    );
  const updates = open();
  t.after(() => {
    updates.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    updates,
    open,
    calls,
    advance: (ms: number) => (now += ms),
    reply: (fn: () => Response) => (reply = fn),
  };
}

test('compares panel versions', () => {
  assert.equal(newerVersion('0.4.0', '0.3.0'), true);
  assert.equal(newerVersion('0.3.1', '0.3.0'), true);
  assert.equal(newerVersion('1.0.0', '0.9.9'), true);
  assert.equal(newerVersion('0.10.0', '0.9.0'), true);
  assert.equal(newerVersion('v0.4.0', '0.3.0'), true);
  assert.equal(newerVersion('0.3.0', '0.3.0'), false);
  assert.equal(newerVersion('0.3.0', '0.4.0-dev'), false);
  assert.equal(newerVersion('0.4.0', '0.4.0-dev'), false);
  assert.equal(newerVersion('0.4.0', 'unknown'), false);
  assert.equal(newerVersion('latest', '0.3.0'), false);
});

test('reports a newer version with its notes', async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.updates.status(), {
    enabled: true,
    current: '0.3.0',
    checked_at: null,
    latest: null,
    available: false,
    failed: false,
  });
  await f.updates.tick();
  const status = f.updates.status();
  assert.equal(status.available, true);
  assert.deepEqual(status.latest, { version: '0.4.0', date: '2026-12-15', notes: 'Что нового' });
  assert.ok(status.checked_at);
  assert.equal(f.calls[0]!.get('user-agent'), 'openflux-panel');
});

test('the running version is not offered', async (t) => {
  const f = fixture(t);
  f.reply(() => announce('0.3.0'));
  await f.updates.tick();
  assert.equal(f.updates.status().latest?.version, '0.3.0');
  assert.equal(f.updates.status().available, false);
});

test('checks once a day and sends the ETag back', async (t) => {
  const f = fixture(t);
  f.reply(() => Response.json({ version: '0.4.0' }, { headers: { etag: '"abc"' } }));
  await f.updates.tick();
  f.advance(23 * HOUR);
  await f.updates.tick();
  assert.equal(f.calls.length, 1);
  f.advance(2 * HOUR);
  f.reply(() => new Response(null, { status: 304 }));
  await f.updates.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1]!.get('if-none-match'), '"abc"');
  assert.equal(f.updates.status().latest?.version, '0.4.0');
  assert.equal(Date.parse(f.updates.status().checked_at!), 1_000_000_000 + 25 * HOUR);
});

test('a failure keeps the last answer and retries after six hours', async (t) => {
  const f = fixture(t);
  await f.updates.tick();
  const checked = f.updates.status().checked_at;
  f.advance(25 * HOUR);
  f.reply(() => new Response('gone', { status: 404 }));
  await f.updates.tick();
  assert.equal(f.updates.status().latest?.version, '0.4.0');
  assert.equal(f.updates.status().checked_at, checked);
  assert.equal(f.updates.status().failed, true);
  f.advance(5 * HOUR);
  await f.updates.tick();
  assert.equal(f.calls.length, 2);
  f.advance(HOUR);
  f.reply(() => {
    throw new TypeError('fetch failed');
  });
  await f.updates.tick();
  assert.equal(f.calls.length, 3);
  assert.equal(f.updates.status().latest?.version, '0.4.0');
});

test('a manual check asks at once, at most once a minute, even with daily checks off', async (t) => {
  const f = fixture(t);
  f.updates.configure(false);
  f.reply(() => new Response('unavailable', { status: 503 }));
  assert.equal((await f.updates.checkNow()).failed, true);
  f.advance(30_000);
  await f.updates.checkNow();
  assert.equal(f.calls.length, 1);
  f.advance(30_000);
  f.reply(() => announce('0.4.0'));
  const status = await f.updates.checkNow();
  assert.equal(f.calls.length, 2);
  assert.deepEqual([status.failed, status.available, status.enabled], [false, true, false]);
});

test('an announcement must carry a version; date and notes are optional and bounded', async (t) => {
  const f = fixture(t);
  f.reply(() => Response.json({ version: '0.4.0/../evil' }));
  await f.updates.tick();
  assert.equal(f.updates.status().latest, null);
  assert.equal(f.updates.status().failed, true);
  f.advance(7 * HOUR);
  f.reply(() => announce('0.4.0', { date: 'yesterday', notes: '  ' + 'x'.repeat(5000) }));
  await f.updates.tick();
  const latest = f.updates.status().latest!;
  assert.equal(latest.date, null);
  assert.equal(latest.notes.length, 4000);
});

test('turned off, it asks nothing; the setting survives a restart', async (t) => {
  const f = fixture(t);
  assert.equal(f.updates.configure(false).enabled, false);
  await f.updates.tick();
  assert.equal(f.calls.length, 0);
  const reopened = f.open();
  assert.equal(reopened.status().enabled, false);
  reopened.configure(true);
  await reopened.tick();
  assert.equal(f.calls.length, 1);
  reopened.close();
});

test('the owner reads and turns off checks over HTTP', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-updates-')),
    password = 'test-panel-password',
    headers = { host: 'localhost', 'x-panel': '1', origin: 'http://localhost', 'content-type': 'application/json' };
  await setPassword(root, password);
  const app = await buildApp({ installation: root });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal((await app.inject({ url: '/api/panel/updates', headers })).statusCode, 401);
  const login = await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password } });
  const session = { ...headers, cookie: String(login.headers['set-cookie']).split(';')[0]! };
  const post = (url: string, headers: Record<string, string>, payload: object) =>
    app.inject({ method: 'POST', url, headers, payload });
  assert.equal((await post('/api/panel/updates', session, { enabled: false })).statusCode, 403);
  assert.equal((await post('/api/panel/updates/check', session, {})).statusCode, 403);
  const csrf = { ...session, 'x-csrf-token': login.json<PanelSession>().csrf! };
  assert.equal((await post('/api/panel/updates', csrf, {})).statusCode, 400);
  const url = '/api/panel/updates/install',
    body = { password, version: '0.4.0' };
  assert.equal((await post(url, headers, body)).statusCode, 401);
  assert.equal((await post(url, session, body)).statusCode, 403);
  assert.equal((await post(url, csrf, { ...body, version: '../0.4.0' })).statusCode, 400);
  assert.equal((await post(url, csrf, { ...body, password: 'incorrect' })).statusCode, 403);
  assert.equal((await post(url, csrf, body)).statusCode, 409);
  const off = await post('/api/panel/updates', csrf, { enabled: false });
  assert.equal(off.json<PanelUpdateStatus>().enabled, false);
  const status = await app.inject({ url: '/api/panel/updates', headers: session });
  assert.deepEqual(status.json<PanelUpdateStatus>(), { ...off.json<PanelUpdateStatus>() });
  assert.equal(status.json<PanelUpdateStatus>().latest, null);
});

test('only the announced upgrade can start, and the next panel reads its result', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'panel-install-'));
  const path = join(root, 'state');
  const calls: string[] = [];
  const installer = new PanelInstaller(path, async (version) => {
    calls.push(version);
    writeFileSync(path, version + ' installing\n');
    return '';
  });
  const updates = new PanelUpdates(
    root,
    async () => announce('0.4.0'),
    Date.now,
    () => '0.3.0',
    installer,
  );
  t.after(() => {
    updates.close();
    rmSync(root, { recursive: true, force: true });
  });
  await updates.tick();
  await assert.rejects(updates.install('0.3.0'), { code: 'update_changed' });
  await assert.rejects(updates.install('0.5.0'), { code: 'update_changed' });
  const first = updates.install('0.4.0');
  await assert.rejects(updates.install('0.4.0'), { code: 'update_busy' });
  assert.equal((await first).stage, 'downloading');
  assert.equal(updates.status().installation?.stage, 'installing');
  await assert.rejects(updates.install('0.4.0'), { code: 'update_busy' });
  assert.deepEqual(calls, ['0.4.0']);
  writeFileSync(path, '0.4.0 done\n');
  const reopened = new PanelInstaller(path);
  assert.deepEqual(reopened.status(), { version: '0.4.0', stage: 'done' });
  assert.equal(reopened.busy(), false);
  writeFileSync(path, '0.4.0 failed\n');
  assert.equal(reopened.status()?.stage, 'failed');
  const unavailable = new PanelInstaller(path, async () => {
    throw Error('offline');
  });
  await assert.rejects(unavailable.start('0.4.0'), { code: 'update_unavailable' });
  assert.equal(unavailable.busy(), false);
});
