import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../app.js';
import { setPassword, digest } from '../core/auth.js';
import { Registry } from '../core/registry.js';
import { Jobs } from '../core/jobs.js';
import type { AccountsTable, JobsTable } from './api-types.js';

test('paged API sorts and filters jobs of all sessions and clamps missing pages', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-lists-'));
  await setPassword(root, 'test-password');
  const app = await buildApp({ installation: root }),
    registry = new Registry(root);
  t.after(async () => {
    await app.close();
    registry.close();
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
  const owner = digest(cookie.split('=')[1]!),
    jobs = new Jobs(registry);
  for (let i = 0; i < 103; i++) {
    // One job of another session of the same owner is listed; a system job is not.
    const job = jobs.enqueue(
      i === 102 ? '@watchdog' : i === 101 ? 'another-session' : owner,
      String(i),
      'request',
      () => ({
        kind: i === 0 ? 'node.start' : 'node.stop',
        resource: 'system:l3',
        payload: {},
      }),
    );
    jobs.update(job.id, 'succeeded', 'complete');
  }
  for (const name of ['Тест 11', 'Тест 2']) registry.createAccount('mailru', name);
  async function get<T>(url: string) {
    const res = await app.inject({ url, headers: { host: 'localhost', cookie } });
    assert.equal(res.statusCode, 200);
    return res.json<T>();
  }
  const last = await get<JobsTable>('/api/jobs?sort=created_at&order=asc&page=999&size=10');
  assert.equal(last.total, 102);
  assert.equal(last.jobs.length, 2);
  assert.equal(last.query.page, 11);
  const filtered = await get<JobsTable>('/api/jobs?q=' + encodeURIComponent('Запуск') + '&sort=operation');
  assert.equal(filtered.total, 1);
  assert.equal(filtered.jobs[0]!.kind, 'node.start');
  assert.equal((await get<JobsTable>('/api/jobs')).jobs.length, 100);
  const accounts = await get<AccountsTable>('/api/accounts?q=' + encodeURIComponent('тест') + '&sort=name&order=desc');
  assert.deepEqual(
    accounts.accounts.map((a) => a.name),
    ['Тест 11', 'Тест 2'],
  );
});
