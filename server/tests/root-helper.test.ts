import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HelperError, rootHelper } from '../core/root-helper.js';

const ID = 'a'.repeat(32);

/** A helper socket that records requests and answers with `reply`. */
async function helper(t: { after: (fn: () => void) => void }, reply: (request: string, socket: Socket) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'openflux-helper-'));
  const path = join(directory, 'helper.sock');
  const requests: string[] = [];
  const server = createServer((socket) => {
    let text = '';
    socket.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    socket.on('end', () => {
      requests.push(text);
      reply(text, socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  t.after(() => {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { path, requests };
}
const options = (socket: string) => ({ socket, timeout: 2000, limit: 1024 });

test('a command is one line and the output follows "ok"', async (t) => {
  const h = await helper(t, (_request, socket) => socket.end('ok\n{"ready":true}\n'));
  assert.equal(await rootHelper(['l3', 'status'], options(h.path)), '{"ready":true}\n');
  await rootHelper(['node', 'restart', ID], options(h.path));
  assert.deepEqual(h.requests, ['l3 status\n', `node restart ${ID}\n`]);
});

test('a failed command carries its exit status', async (t) => {
  const h = await helper(t, (_request, socket) => socket.end('fail 3\n'));
  await assert.rejects(
    rootHelper(['node', 'start', ID], options(h.path)),
    (error) => error instanceof HelperError && error.status === 3,
  );
});

test('no helper, a garbled answer, a timeout and too much output are unavailable', async (t) => {
  const unavailable = (error: unknown) => error instanceof HelperError && error.status === undefined;
  await assert.rejects(rootHelper(['l3', 'status'], options('/nonexistent/helper.sock')), unavailable);
  const garbled = await helper(t, (_request, socket) => socket.end('maybe\n'));
  await assert.rejects(rootHelper(['l3', 'status'], options(garbled.path)), unavailable);
  const silent = await helper(t, () => {});
  await assert.rejects(rootHelper(['l3', 'status'], { ...options(silent.path), timeout: 50 }), unavailable);
  const flood = await helper(t, (_request, socket) => socket.end('ok\n' + 'x'.repeat(4096)));
  await assert.rejects(rootHelper(['node', 'logs', ID], options(flood.path)), unavailable);
});

test('a node command needs a node ID', () => {
  assert.throws(() => rootHelper(['node', 'stop', '../../etc'], options('/nonexistent')), /Invalid instance ID/);
});
