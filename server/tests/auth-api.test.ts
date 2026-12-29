import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../app.js';
import { Registry } from '../core/registry.js';
import { Auth, digest, LOGIN_ATTEMPTS, setPassword } from '../core/auth.js';
import type {
  AccountsTable,
  AdapterCatalog,
  ApiErrorBody,
  Created,
  JobRecord,
  JobsTable,
  NodeListResult,
  PanelSession,
  YandexAccountStatus,
} from './api-types.js';
const headers = { host: 'localhost', 'x-panel': '1', origin: 'http://localhost', 'content-type': 'application/json' };
const password = 'test-panel-password';
async function fixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-auth-'));
  await setPassword(root, password);
  const registry = new Registry(root);
  // A node the panel manages, stopped, without files: enough for listing and job validation.
  const node = registry.createNode('Original', 'boards');
  registry.transaction((db) =>
    db
      .prepare('INSERT INTO managed_nodes VALUES (?,?,?,?,?,?,?)')
      .run(node, 'v0.17.1', 'l4', 'ready', null, 'original-resource', null),
  );
  registry.close();
  const app = await buildApp({ installation: root });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, app, node };
}
async function login(app: Awaited<ReturnType<typeof buildApp>>) {
  const result = await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password } });
  assert.equal(result.statusCode, 200, result.body);
  return { cookie: String(result.headers['set-cookie']).split(';')[0]!, csrf: result.json<PanelSession>().csrf! };
}
test('password verifier permissions, expiry, revocation and durable hashed sessions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-session-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await setPassword(root, password);
  assert.equal(statSync(join(root, 'data/password.json')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(root, 'data/password.json'), 'utf8').includes(password));
  let now = Date.now();
  let registry = new Registry(root);
  const auth = new Auth(registry, () => now);
  const token = await auth.login(password, '127.0.0.1');
  assert.equal(auth.owner(token), digest(token));
  assert.ok(!readFileSync(registry.layout.database).includes(Buffer.from(token)));
  registry.close();
  registry = new Registry(root);
  const reopened = new Auth(registry, () => now);
  assert.equal(reopened.owner(token), digest(token));
  now += 13 * 3600000;
  assert.equal(reopened.owner(token), undefined);
  now = Date.now();
  const fresh = await reopened.login(password, '127.0.0.1');
  registry.close();
  await setPassword(root, 'different-password');
  registry = new Registry(root);
  assert.equal(new Auth(registry).owner(fresh), undefined);
  registry.close();
});
test('API enforces login, strict schemas, Origin, CSRF, limits and logout', async (t) => {
  const { app } = await fixture(t);
  assert.equal((await app.inject({ url: '/api/nodes', headers: { host: 'localhost' } })).statusCode, 401);
  for (const bad of [
    { ...headers, origin: 'https://localhost' },
    { ...headers, origin: 'http://evil.test' },
    { ...headers, 'x-panel': '' },
    { ...headers, 'sec-fetch-site': 'cross-site' },
  ]) {
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/login', headers: bad, payload: { password } })).statusCode,
      403,
    );
  }
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password: 42 } })).statusCode,
    400,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password, extra: 'SECRET' } }))
      .statusCode,
    400,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/login', headers, payload: '{bad SECRET' })).statusCode,
    400,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/login',
        headers: { ...headers, 'content-type': 'text/plain' },
        payload: password,
      })
    ).statusCode,
    415,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password: 'x'.repeat(70000) } }))
      .statusCode,
    413,
  );
  const session = await login(app);
  const h = { ...headers, cookie: session.cookie };
  const status = await app.inject({ url: '/api/session', headers: h });
  assert.equal(status.json<PanelSession>().csrf, session.csrf);
  assert.equal((await app.inject({ url: '/api/nodes', headers: h })).json<NodeListResult>().nodes.length, 1);
  assert.equal((await app.inject({ url: '/api/nodes', headers: { ...h, host: 'evil.test' } })).statusCode, 403);
  assert.equal(
    (
      await app.inject({
        url: '/api/nodes',
        remoteAddress: '8.8.8.8',
        headers: { ...h, 'x-forwarded-for': '127.0.0.1' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ url: '/api/nodes', headers: { ...h, cookie: session.cookie + '; ' + session.cookie } }))
      .statusCode,
    401,
  );
  assert.equal((await app.inject({ method: 'POST', url: '/api/logout', headers: h, payload: {} })).statusCode, 403);
  const out = await app.inject({
    method: 'POST',
    url: '/api/logout',
    headers: { ...h, 'x-csrf-token': session.csrf },
    payload: {},
  });
  assert.equal(out.statusCode, 200);
  assert.match(String(out.headers['set-cookie']), /Max-Age=0/);
  assert.equal((await app.inject({ url: '/api/nodes', headers: h })).statusCode, 401);
});
test('password change requires current password and revokes every session', async (t) => {
  const { app, root } = await fixture(t);
  const a = await login(app),
    b = await login(app);
  const url = '/api/password',
    payload = { current_password: password, new_password: 'new-panel-password' };
  const h = { ...headers, cookie: a.cookie, 'x-csrf-token': a.csrf };
  assert.equal(
    (await app.inject({ method: 'POST', url, headers: { ...headers, 'x-csrf-token': a.csrf }, payload })).statusCode,
    401,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url, headers: { ...headers, cookie: a.cookie }, payload })).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url, headers: h, payload: { ...payload, new_password: 'short' } })).statusCode,
    400,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url, headers: h, payload: { ...payload, extra: 'SECRET' } })).statusCode,
    400,
  );
  const wrong = await app.inject({
    method: 'POST',
    url,
    headers: h,
    payload: { ...payload, current_password: 'wrong' },
  });
  assert.equal(wrong.statusCode, 403);
  assert.equal(wrong.json<ApiErrorBody>().code, 'invalid_password');
  assert.equal(
    (await app.inject({ url: '/api/session', headers: { ...headers, cookie: b.cookie } })).json<PanelSession>()
      .logged_in,
    true,
  );
  const changed = await app.inject({ method: 'POST', url, headers: h, payload });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.match(String(changed.headers['set-cookie']), /Max-Age=0/);
  assert.ok(!readFileSync(join(root, 'data/password.json'), 'utf8').includes(payload.new_password));
  for (const session of [a, b])
    assert.equal(
      (await app.inject({ url: '/api/session', headers: { ...headers, cookie: session.cookie } })).json<PanelSession>()
        .logged_in,
      false,
    );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password } })).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password: payload.new_password } }))
      .statusCode,
    200,
  );
});
test('wrong current passwords in change requests share the login attempt limit', async (t) => {
  const { app } = await fixture(t),
    session = await login(app);
  const h = { ...headers, cookie: session.cookie, 'x-csrf-token': session.csrf };
  for (let i = 0; i < LOGIN_ATTEMPTS; i++)
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/password',
          headers: h,
          payload: { current_password: 'wrong', new_password: 'new-panel-password' },
        })
      ).statusCode,
      403,
    );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/password',
        headers: h,
        payload: { current_password: password, new_password: 'new-panel-password' },
      })
    ).statusCode,
    429,
  );
});
test('failed logins are throttled durably and tokens rotate at login', async (t) => {
  const { app, root } = await fixture(t);
  const first = await login(app);
  const response = await app.inject({
    method: 'POST',
    url: '/api/login',
    headers: { ...headers, cookie: first.cookie },
    payload: { password },
  });
  assert.match(String(response.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  assert.equal(
    (await app.inject({ url: '/api/session', headers: { ...headers, cookie: first.cookie } })).json<PanelSession>()
      .logged_in,
    false,
  );
  for (let i = 0; i < LOGIN_ATTEMPTS; i++)
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password: 'wrong' } })).statusCode,
      403,
    );
  const limited = await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password } });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['retry-after'], '60');
  await app.close();
  const second = await buildApp({ installation: root });
  try {
    assert.equal(
      (await second.inject({ method: 'POST', url: '/api/login', headers, payload: { password } })).statusCode,
      429,
    );
  } finally {
    await second.close();
  }
});
test('successful logins are never limited and reset failures of the same address', async (t) => {
  const { app } = await fixture(t);
  for (let i = 0; i < 3 * LOGIN_ATTEMPTS; i++) await login(app);
  const attempt = (remoteAddress: string, value: string) =>
    app.inject({ method: 'POST', url: '/api/login', headers, remoteAddress, payload: { password: value } });
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < LOGIN_ATTEMPTS - 1; i++) assert.equal((await attempt('192.168.0.10', 'wrong')).statusCode, 403);
    assert.equal((await attempt('192.168.0.10', password)).statusCode, 200, 'a success clears earlier failures');
  }
});
test('failures from one address do not lock out another', async (t) => {
  const { app } = await fixture(t);
  const attempt = (remoteAddress: string, value: string) =>
    app.inject({ method: 'POST', url: '/api/login', headers, remoteAddress, payload: { password: value } });
  for (let host = 10; host < 15; host++)
    for (let i = 0; i < LOGIN_ATTEMPTS; i++)
      assert.equal((await attempt('192.168.0.' + host, 'wrong')).statusCode, 403);
  assert.equal((await attempt('192.168.0.10', password)).statusCode, 429);
  assert.equal((await attempt('192.168.0.20', password)).statusCode, 200);
});
test('API errors keep the panel format when static files are served, as in production', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-static-'));
  await setPassword(root, password);
  const web = mkdtempSync(join(tmpdir(), 'openflux-web-'));
  writeFileSync(join(web, 'index.html'), '<!doctype html>');
  const app = await buildApp({ installation: root, staticRoot: web });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(web, { recursive: true, force: true });
  });
  const denied = await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password: 'wrong' } });
  assert.equal(denied.statusCode, 403);
  assert.deepEqual(denied.json(), { error: 'Неверный пароль', code: 'invalid_password' });
  const invalid = await app.inject({
    method: 'POST',
    url: '/api/login',
    headers,
    payload: { password: 'x', extra: 1 },
  });
  assert.equal(invalid.statusCode, 400);
  assert.deepEqual(invalid.json(), { error: 'Некорректный запрос', code: 'invalid_request' });
  const page = await app.inject({ url: '/nodes', headers: { host: 'localhost', accept: 'text/html' } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /doctype/);
});
test('two sessions share the job list but not job details, idempotency and validation', async (t) => {
  const { app, node } = await fixture(t);
  const a = await login(app),
    b = await login(app);
  const h = { ...headers, cookie: a.cookie, 'x-csrf-token': a.csrf, 'idempotency-key': 'rename-request-0001' };
  const payload = { kind: 'node.rename', node_id: node, name: 'Renamed' };
  const responses = await Promise.all(
    [1, 2].map(() => app.inject({ method: 'POST', url: '/api/jobs', headers: h, payload })),
  );
  for (const r of responses) assert.equal(r.statusCode, 202, r.body);
  assert.equal(responses[0]!.json<JobRecord>().node_id, node);
  const id = responses[0]!.json<JobRecord>().id;
  assert.equal(responses[1]!.json<JobRecord>().id, id);
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/jobs', headers: h, payload: { ...payload, name: 'Other' } }))
      .statusCode,
    409,
  );
  assert.equal(
    (await app.inject({ url: '/api/jobs/' + id, headers: { ...headers, cookie: b.cookie } })).statusCode,
    404,
  );
  // Another device of the same owner sees the job in the list, without its details.
  const shared = (await app.inject({ url: '/api/jobs', headers: { ...headers, cookie: b.cookie } })).json<JobsTable>()
    .jobs;
  assert.deepEqual(
    shared.map((j) => [j.id, j.kind, j.own]),
    [[id, 'node.rename', false]],
  );
  const mine = (await app.inject({ url: '/api/jobs', headers: { ...headers, cookie: a.cookie } })).json<JobsTable>()
    .jobs;
  assert.equal(mine[0]!.own, true);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/logout',
        headers: { ...headers, cookie: b.cookie, 'x-csrf-token': a.csrf },
        payload: {},
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ url: '/api/nodes', headers: { ...headers, cookie: a.cookie } })).json<NodeListResult>()
      .nodes[0]!.name,
    'Renamed',
  );
  const result = await app.inject({ url: '/api/jobs/' + id, headers: { ...headers, cookie: a.cookie } });
  assert.equal(result.json<JobRecord>().state, 'succeeded');
  assert.ok(!result.body.includes('owner'));
  assert.ok(!result.body.includes('payload'));
  for (const bad of [
    { kind: 'shell', command: 'SECRET' },
    { ...payload, node_id: '../bad' },
    { kind: 'engine.install', version: 'main' },
    { ...payload, name: '\nSECRET' },
  ]) {
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...h, 'idempotency-key': 'invalid-request-0001' },
      payload: bad,
    });
    assert.equal(invalid.statusCode, 400);
    assert.ok(!invalid.body.includes('SECRET'));
  }
});

test('server restart preserves session and reconciles a finished effect without replaying request', async (t) => {
  const { Jobs } = await import('../core/jobs.js');
  const { app, root, node } = await fixture(t);
  const session = await login(app);
  await app.close();
  const registry = new Registry(root),
    jobs = new Jobs(registry);
  const owner = digest(session.cookie.split('=')[1]!);
  const input = { kind: 'node.rename', node_id: node, name: 'After crash' };
  const request = JSON.stringify(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)));
  const job = jobs.enqueue(owner, 'restart-request-001', request, () => ({
    kind: 'node.rename',
    resource: 'node:' + node,
    payload: { node_id: node, name: 'After crash' },
  }));
  jobs.update(job.id, 'running', 'working', true);
  registry.renameNode(node, 'After crash');
  registry.close();
  const restarted = await buildApp({ installation: root });
  try {
    const h = {
      ...headers,
      cookie: session.cookie,
      'x-csrf-token': session.csrf,
      'idempotency-key': 'restart-request-001',
    };
    const response = await restarted.inject({ url: '/api/jobs/' + job.id, headers: h });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json<JobRecord>().state, 'succeeded');
    assert.equal(response.json<JobRecord>().progress, 'reconciled');
    const replay = await restarted.inject({ method: 'POST', url: '/api/jobs', headers: h, payload: input });
    assert.equal(replay.statusCode, 202);
    assert.equal(replay.json<JobRecord>().id, job.id);
  } finally {
    await restarted.close();
  }
});

test('MAX API validates nested secrets and the old Yandex transport is rejected', async (t) => {
  const { app } = await fixture(t),
    session = await login(app);
  const h = {
    ...headers,
    cookie: session.cookie,
    'x-csrf-token': session.csrf,
    'idempotency-key': 'transport-request-0001',
  };
  const catalog = (await app.inject({ url: '/api/adapters', headers: h })).json<AdapterCatalog>();
  assert.equal(catalog.adapters.find((a: { type: string }) => a.type === 'oneme')!.profile, 'max-fields');
  // The old Yandex transport of the Python panel has no adapter.
  const legacy = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: h,
    payload: {
      kind: 'node.create',
      name: 'Legacy',
      transport: 'yandex',
      url: 'https://docs.yandex.ru/edit/d/old-document',
      mode: 'l3',
      start: false,
    },
  });
  assert.equal(legacy.statusCode, 400);
  assert.equal(legacy.json<ApiErrorBody>().code, 'unsupported_transport');
  assert.ok(
    catalog.adapters.some(
      (a: { type: string; automatic_resource: boolean }) => a.type === 'cupsonline' && a.automatic_resource,
    ),
  );
  assert.ok(catalog.adapters.some((a: { type: string }) => a.type === 'mailru'));
  const invalid = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: h,
    payload: {
      kind: 'node.create',
      name: 'MAX',
      transport: 'oneme',
      url: '',
      mode: 'l3',
      start: false,
      max: { server_token: 'SECRET', client_token: 'SECRET', server_uid: '101', command: 'SECRET' },
    },
  });
  assert.equal(invalid.statusCode, 400);
  assert.ok(!invalid.body.includes('SECRET'));
});

test('explicit LAN origin accepts private clients, rejects foreign Host/Origin and public clients', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-lan-'));
  await setPassword(root, password);
  const origin = 'http://192.168.0.50:8080',
    app = await buildApp({ installation: root, origin });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const h = { ...headers, host: '192.168.0.50:8080', origin };
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/login',
        remoteAddress: '192.168.0.42',
        headers: h,
        payload: { password },
      })
    ).statusCode,
    200,
  );
  for (const extra of [
    { headers: { ...h, host: 'evil.test' } },
    { headers: { ...h, origin: 'http://evil.test' } },
    { headers: h, remoteAddress: '8.8.8.8' },
  ]) {
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/login',
          remoteAddress: '192.168.0.42',
          ...extra,
          payload: { password },
        })
      ).statusCode,
      403,
    );
  }
});

test('node table GET query is authenticated, filters rows, and normalizes unsafe query values', async (t) => {
  const { app, node } = await fixture(t);
  assert.equal((await app.inject({ url: '/api/nodes?status=all', headers })).statusCode, 401);
  const session = await login(app),
    h = { ...headers, cookie: session.cookie };
  const hidden = (await app.inject({ url: '/api/nodes?status=running', headers: h })).json<NodeListResult>();
  assert.equal(hidden.total, 0);
  const result = await app.inject({
    url: '/api/nodes?status=all&management=all&transport=boards&q=Original&size=10&page=99',
    headers: h,
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json<NodeListResult>().total, 1);
  assert.equal(result.json<NodeListResult>().nodes[0]!.id, node);
  assert.equal(result.json<NodeListResult>().query.page, 1);
  assert.equal(
    (await app.inject({ url: '/api/nodes?status=all&deletion=deleted', headers: h })).json<NodeListResult>().total,
    0,
  );
  const invalid = await app.inject({ url: '/api/nodes?status=all&sort=DROP&size=-1&page=../', headers: h });
  assert.equal(invalid.statusCode, 200);
  assert.equal(invalid.json<NodeListResult>().query.sort, 'name');
  assert.equal(invalid.json<NodeListResult>().query.size, 25);
  const payload = { kind: 'node.purge', node_id: node, confirm: node };
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/jobs',
        headers: { ...h, 'idempotency-key': 'purge-request-0001' },
        payload,
      })
    ).statusCode,
    403,
  );
  const denied = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { ...h, 'x-csrf-token': session.csrf, 'idempotency-key': 'purge-request-0001' },
    payload,
  });
  // Only a deleted node can be purged; an unknown ID is not the panel's.
  assert.equal(denied.statusCode, 409);
  const unknown = 'f'.repeat(32);
  const missing = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { ...h, 'x-csrf-token': session.csrf, 'idempotency-key': 'purge-request-0002' },
    payload: { kind: 'node.purge', node_id: unknown, confirm: unknown },
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json<ApiErrorBody>().code, 'not_managed');
});

test('authenticated account API isolates Yandex settings and accepts MAX credentials privately', async (t) => {
  const { app, root } = await fixture(t),
    session = await login(app);
  const h = { ...headers, cookie: session.cookie, 'x-csrf-token': session.csrf };
  const create = async (provider: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: h,
      payload: { name: 'Профиль', provider },
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<Created>().id;
  };
  const id = await create('yandex'),
    max = await create('max');
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/accounts/' + max + '/max/login/start',
        headers: h,
        payload: { phone: '79991234567' },
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/accounts/' + max + '/max/login/confirm',
        headers: h,
        payload: { attempt: 'a0f33664-bf2b-47bd-8fbd-14ea01126724', code: '123456' },
      })
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/accounts/' + max + '/max/login/start',
        headers,
        payload: { phone: '+79991234567' },
      })
    ).statusCode,
    401,
  );
  const base = '/api/accounts/' + id + '/yandex';
  assert.equal(
    (await app.inject({ method: 'POST', url: base + '/settings', headers: h, payload: { expected_login: 'second' } }))
      .statusCode,
    200,
  );
  assert.equal((await app.inject({ url: base, headers: h })).json<YandexAccountStatus>().expected_login, 'second');
  assert.equal((await app.inject({ url: '/api/yandex', headers: h })).json<YandexAccountStatus>().expected_login, '');
  assert.equal((await app.inject({ url: '/api/accounts/' + max + '/yandex', headers: h })).statusCode, 400);
  const token = 'secret'.repeat(30);
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: '/api/accounts/' + max + '/max',
        headers: h,
        payload: { token, viewer_id: '123' },
      })
    ).statusCode,
    200,
  );
  const list = await app.inject({ url: '/api/accounts', headers: h });
  assert.ok(!list.body.includes(token));
  assert.equal(list.json<AccountsTable>().accounts.find((a: { id: string }) => a.id === max)!.viewer_id, '123');
  const logout = (account: string, confirm = account, localOnly = false) =>
    app.inject({
      method: 'POST',
      url: '/api/accounts/' + account + '/logout',
      headers: h,
      payload: { confirm, ...(localOnly ? { local_only: true } : {}) },
    });
  assert.equal((await logout(max, id)).statusCode, 400);
  assert.equal((await logout(id)).statusCode, 400);
  for (const provider of ['max', 'mailru', 'cups']) {
    const account = provider === 'max' ? max : await create(provider);
    const dir = join(root, 'data', 'accounts', account);
    if (provider !== 'max') {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, provider + '.json'), '{}', { mode: 0o600 });
    }
    const status = async () =>
      (await app.inject({ url: '/api/accounts', headers: h }))
        .json<AccountsTable>()
        .accounts.find((a) => a.id === account)!;
    assert.equal((await status()).configured, true);
    const response = await logout(account, account, provider === 'max');
    assert.equal(response.statusCode, 200, response.body);
    const after = await status();
    assert.equal(after.configured, false);
    assert.equal(after.viewer_id, undefined);
    assert.equal((await logout(account)).statusCode, 200);
  }
  assert.equal(
    (await app.inject({ method: 'DELETE', url: '/api/accounts/' + id, headers: h, payload: { confirm: max } }))
      .statusCode,
    400,
  );
  assert.equal(
    (await app.inject({ method: 'DELETE', url: '/api/accounts/' + id, headers: h, payload: { confirm: id } }))
      .statusCode,
    200,
  );
  assert.equal((await app.inject({ url: base, headers: h })).statusCode, 404);
});
