import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCoreStatus } from '../core/node-services.js';

test('IPC status handles fragmented frames, rejects corrupt and oversized input', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ofp-ipc-')),
    path = join(dir, 'ipc.sock');
  let response = Buffer.alloc(0);
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.write(response.subarray(0, 3));
    setTimeout(() => socket.end(response.subarray(3)), 5);
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  const frame = (type: number, value: unknown) => {
    const body = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(5);
    header.writeUInt32BE(body.length + 1);
    header[4] = type;
    return Buffer.concat([header, body]);
  };
  const status = { running: true, connected: false, bytes_in: 23, bytes_out: 42 };
  response = Buffer.concat([frame(1, { message: 'ignored' }), frame(3, status)]);
  assert.deepEqual(await readCoreStatus(path), status);
  response = frame(3, { ...status, bytes_in: -1 });
  await assert.rejects(readCoreStatus(path));
  response = Buffer.alloc(5);
  response.writeUInt32BE(2 ** 24);
  await assert.rejects(readCoreStatus(path));
});
