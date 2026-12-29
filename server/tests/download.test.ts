import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { download } from '../core/engine.js';

const url = 'https://github.com/p1neappleXpress/OpenFlux/releases/download/v0.17.1/openflux-linux-amd64';
const binaryLimit = 128 * 1024 * 1024;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
function fixture(t: TestContext, limit = binaryLimit) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let signal!: AbortSignal;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
    }),
  );
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    signal = init.signal!;
    signal.addEventListener('abort', () => body.error(signal.reason), { once: true });
    return response;
  });
  const result = download(url, limit);
  // Observe rejections immediately: a tick may abort before assert.rejects.
  void result.catch(() => {});
  return { body, result, signal: () => signal };
}

test('a progressing binary download can exceed two minutes', async (t) => {
  const f = fixture(t);
  await turn();
  for (let n = 0; n < 8; n++) {
    t.mock.timers.tick(29_000);
    f.body.enqueue(Uint8Array.of(n));
    await turn();
  }
  f.body.close();
  assert.deepEqual(await f.result, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
  t.mock.timers.tick(600_000);
  assert.equal(f.signal().aborted, false, 'success clears both timers');
});

test('a stalled response body aborts after 30 seconds without new bytes', async (t) => {
  const f = fixture(t);
  await turn();
  f.body.enqueue(Uint8Array.of(1));
  await turn();
  t.mock.timers.tick(30_000);
  await turn();
  await assert.rejects(f.result, /stalled/);
  assert.equal(f.signal().aborted, true);
});

test('a stalled connection before response headers also aborts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: unknown, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason as Error), { once: true });
      }),
  );
  const result = download(url, binaryLimit);
  void result.catch(() => {});
  t.mock.timers.tick(30_000);
  await assert.rejects(result, /stalled/);
});

test('continuous small progress cannot extend the ten minute total deadline', async (t) => {
  const f = fixture(t);
  await turn();
  for (let n = 0; n < 20; n++) {
    t.mock.timers.tick(29_000);
    f.body.enqueue(Uint8Array.of(n));
    await turn();
  }
  t.mock.timers.tick(20_000);
  await turn();
  await assert.rejects(f.result, /timed out/);
});

test('checksum metadata retains its shorter total deadline', async (t) => {
  const f = fixture(t, 1024 * 1024);
  await turn();
  for (let n = 0; n < 4; n++) {
    t.mock.timers.tick(29_000);
    f.body.enqueue(Uint8Array.of(n));
    await turn();
  }
  t.mock.timers.tick(4_000);
  await turn();
  await assert.rejects(f.result, /timed out/);
});

test('size and redirect host restrictions remain in force', async (t) => {
  const f = fixture(t, 1);
  await turn();
  f.body.enqueue(Uint8Array.of(1, 2));
  await assert.rejects(f.result, /size limit/);
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }),
  );
  await assert.rejects(download(url, binaryLimit), /Unexpected download host/);
});
