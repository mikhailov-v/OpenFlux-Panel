import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry } from '../core/registry.js';
import { Jobs } from '../core/jobs.js';
import { Cups } from '../core/cups.js';
import { configs, engineResource, settings } from '../core/adapters.js';

test('Cups checks the signed-in identity and room owner, and exports only room IDs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'panel-cups-')),
    reg = new Registry(root);
  t.after(() => {
    reg.close();
    rmSync(root, { recursive: true, force: true });
  });
  const account = reg.createAccount('cups', 'Test');
  const jobs = new Jobs(reg),
    cups = new Cups(reg, jobs);
  const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    email = 'owner@example.invalid';
  let throttled = false,
    creator = 999,
    creates = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input),
      headers = new Headers(init.headers);
    assert.equal(url.origin, 'https://interview.cups.online');
    assert.equal(init.redirect, 'manual');
    if (url.pathname === '/live-coding/auth/')
      return new Response('', { headers: { 'Set-Cookie': 'csrftoken=test; Path=/; Secure' } });
    if (url.pathname === '/api_v2/login/') {
      assert.equal(headers.get('X-CSRFToken'), 'test');
      return new Response(null, { status: 302, headers: { 'Set-Cookie': 'sessionid=mock-session; Path=/; Secure' } });
    }
    assert.match(headers.get('Cookie') ?? '', /sessionid=mock-session/);
    if (url.pathname === '/live-coding/profile/' && throttled) return new Response(null, { status: 429 });
    if (url.pathname === '/live-coding/profile/') return Response.json({ id: 42, email });
    assert.equal(url.pathname, '/live-coding/');
    creates++;
    return Response.json({ room: { uuid, creator_user_id: creator } });
  });
  await cups.login(account.id, email, 'fixture-password');
  assert.ok(
    !readFileSync(join(reg.layout.accountDirectory(account.id), 'cups.json'), 'utf8').includes('fixture-password'),
  );
  throttled = true;
  const before = cups.enqueue('owner', 'preflight', account.id, 'room');
  await assert.rejects(cups.handler().run(before));
  jobs.update(before.id, 'failed', 'operation_failed');
  assert.equal(cups.result('owner', account.id, before.id).retryable, true);
  assert.equal(creates, 0);
  throttled = false;
  const failed = cups.enqueue('owner', 'key1', account.id, 'room');
  await assert.rejects(cups.handler().run(failed));
  assert.equal(cups.result('owner', account.id, failed.id).resource, undefined);
  jobs.update(failed.id, 'failed', 'operation_failed');
  assert.equal(cups.result('owner', account.id, failed.id).retryable, false);
  creator = 42;
  const job = cups.enqueue('owner', 'key2', account.id, 'room');
  await cups.handler().run(job);
  jobs.update(job.id, 'succeeded', 'complete');
  assert.equal(cups.enqueue('owner', 'key2', account.id, 'room').id, job.id);
  assert.equal(creates, 2);
  assert.throws(() => cups.result('other', account.id, job.id));
  const resource = cups.result('owner', account.id, job.id).resource;
  assert.ok(resource);
  const config = settings('cupsonline', resource.url, 'l4');
  const packed = engineResource(config);
  assert.deepEqual(JSON.parse(Buffer.from(packed, 'base64url').toString()), { v: 2, rooms: [uuid] });
  for (const file of Object.values(configs(config, 'c'.repeat(32)))) {
    assert.ok(file.includes('URL = ' + packed));
    assert.ok(!file.includes('mock-session'));
  }
});
