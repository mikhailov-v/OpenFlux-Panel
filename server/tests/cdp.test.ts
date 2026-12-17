import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Cdp, CdpError, type CdpEvent } from '../core/cdp.js';

test('CDP messages are split at NUL bytes however the stream cuts them', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openflux-cdp-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'cdp.sock');
  let peer: Socket | undefined;
  const server = createServer((socket) => (peer = socket));
  server.listen(path);
  await once(server, 'listening');
  t.after(() => server.close());
  const cdp = await Cdp.open(path);
  t.after(() => cdp.close());
  const events: CdpEvent[] = [];
  cdp.on((event) => events.push(event));

  const first = cdp.send('Page.captureScreenshot', {}, 'page');
  const second = cdp.send('Missing.method');
  const [request] = (await once(peer!, 'data')) as [Buffer];
  assert.deepEqual(
    request
      .toString()
      .split('\0')
      .filter(Boolean)
      .map((text) => JSON.parse(text) as unknown),
    [
      { id: 1, method: 'Page.captureScreenshot', params: {}, sessionId: 'page' },
      { id: 2, method: 'Missing.method', params: {} },
    ],
  );
  // A large reply in pieces, an event and an error in one piece, the last split mid-character.
  const reply = Buffer.from(JSON.stringify({ id: 1, result: { data: 'ж'.repeat(100_000) } }) + '\0');
  const rest = Buffer.from(
    JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: 'page' }) +
      '\0' +
      JSON.stringify({ id: 2, error: { message: 'не найдено' } }) +
      '\0',
  );
  const stream = Buffer.concat([reply, rest]);
  for (let at = 0; at < stream.length; at += 7001) peer!.write(stream.subarray(at, at + 7001));
  assert.equal(((await first) as { data: string }).data.length, 100_000);
  await assert.rejects(second, (error) => error instanceof CdpError && error.message === 'не найдено');
  assert.deepEqual(events, [{ method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: 'page' }]);

  // A command without an answer times out; a closed connection rejects what is pending.
  await assert.rejects(cdp.send('Slow.method', {}, undefined, 20), /Slow.method timed out/);
  const pending = cdp.send('Never.answered');
  peer!.destroy();
  await assert.rejects(pending, /closed/);
  assert.equal(cdp.closed, true);
});
