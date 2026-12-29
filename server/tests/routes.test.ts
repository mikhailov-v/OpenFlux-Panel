import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../app.js';
test('history navigation serves shell, never API responses or missing assets', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-routes-')),
    staticRoot = join(root, 'web');
  mkdirSync(staticRoot);
  writeFileSync(join(staticRoot, 'index.html'), '<!doctype html><title>Panel shell</title>');
  const app = await buildApp({ installation: root, staticRoot });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const headers = { host: 'localhost', accept: 'text/html' };
  for (const url of [
    '/nodes',
    '/nodes/' + 'a'.repeat(32),
    '/accounts',
    '/device',
    '/actions',
    '/setup',
    '/missing-page',
  ]) {
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 200, url);
    assert.match(response.body, /Panel shell/);
    assert.match(String(response.headers['cache-control']), /no-store/);
  }
  for (const url of ['/api/missing', '/api/nodes']) assert.equal((await app.inject({ url, headers })).statusCode, 401);
  for (const url of ['/assets/missing.js', '/missing.js', '/api'])
    assert.equal((await app.inject({ url, headers })).statusCode, 404);
  assert.equal(
    (await app.inject({ url: '/device', headers: { host: 'localhost', accept: 'application/json' } })).statusCode,
    404,
  );
});
