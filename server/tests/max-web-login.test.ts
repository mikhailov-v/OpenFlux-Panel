import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { MaxWebLogin, height, width } from '../core/max-web-login.js';
import { ApiError } from '../core/errors.js';

const present = () => [process.execPath];
const token = 'T'.repeat(150);

type Call = { method: string; params: Record<string, unknown>; sessionId?: string };

/**
 * A browser service as the panel sees it: CDP messages ending in NUL on a Unix socket.
 * `answer` returns a command's result; returning undefined answers {}.
 */
async function fakeBrowser(
  t: { after: (fn: () => unknown) => void },
  answer: (call: Call, emit: (method: string, params?: Record<string, unknown>) => void) => unknown,
  /** Connections dropped at once, as systemd does while the previous browser quits. */
  drop = 0,
) {
  const directory = mkdtempSync(join(tmpdir(), 'openflux-max-browser-'));
  const path = join(directory, 'browser.sock');
  const calls: Call[] = [];
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    if (drop > 0) {
      drop--;
      socket.destroy();
      return;
    }
    sockets.push(socket);
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
        const message = JSON.parse(buffer.slice(0, end)) as Call & { id: number };
        buffer = buffer.slice(end + 1);
        calls.push(message);
        const emit = (method: string, params: Record<string, unknown> = {}) =>
          socket.write(JSON.stringify({ method, params, sessionId: 'page' }) + '\0');
        void Promise.resolve(answer(message, emit)).then((result) => {
          if (!socket.destroyed)
            socket.write(JSON.stringify({ id: message.id, result: result ?? {}, sessionId: message.sessionId }) + '\0');
        });
      }
    });
  });
  server.listen(path);
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { path, calls, sockets };
}

/** The usual answers of a browser that shows the MAX sign-in page. */
function browser(signedIn: () => boolean) {
  return (call: Call, emit: (method: string) => void) => {
    if (call.method === 'Target.createTarget') return { targetId: 'max' };
    if (call.method === 'Target.getTargets')
      return {
        targetInfos: [
          { targetId: 'blank', type: 'page' },
          { targetId: 'max', type: 'page' },
        ],
      };
    if (call.method === 'Target.attachToTarget') return { sessionId: 'page' };
    if (call.method === 'Page.navigate') setImmediate(() => emit('Page.domContentEventFired'));
    if (call.method === 'Page.captureScreenshot') return { data: 'SU1BR0U=' };
    if (call.method === 'Runtime.evaluate') {
      const expression = String(call.params.expression);
      if (expression === 'navigator.webdriver') return { result: { value: false } };
      if (expression.includes('Sign in with phone number')) return { result: { value: { x: 100.4, y: 200.6 } } };
      if (expression.includes('querySelectorAll')) return { result: { value: true } };
      if (expression.includes('__oneme_auth'))
        return {
          result: { value: signedIn() ? JSON.stringify({ token, viewerId: 987654321 }) : null },
        };
    }
    return undefined;
  };
}

async function ready(login: MaxWebLogin, attempt: string) {
  for (let i = 0; i < 100; i++) {
    const frame = await login.frame('owner', 'account', attempt);
    if (frame.stage !== 'loading') return frame;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('The browser did not get ready');
}

test('the browser login says what to install when the device has no browser', () => {
  const login = new MaxWebLogin('/nonexistent.sock', () => ['/nonexistent/Xvfb', '/nonexistent/chromium']);
  assert.throws(
    () => login.start('owner', 'account', '+7 900 000-00-00'),
    (error) =>
      error instanceof ApiError &&
      error.status === 409 &&
      error.code === 'max_browser_missing' &&
      error.message.includes('apt-get install chromium xvfb'),
  );
});

test('the browser login drives the MAX page over the service socket and takes the session', async (t) => {
  let signedIn = false;
  const service = await fakeBrowser(
    t,
    browser(() => signedIn),
  );
  const login = new MaxWebLogin(service.path, present);
  t.after(() => login.close());
  const { attempt, width, height } = login.start('owner', 'account', '+7 900 000-00-00');
  assert.deepEqual([width, height], [760, 750]);

  assert.deepEqual(await ready(login, attempt), { stage: 'waiting', image: 'data:image/jpeg;base64,SU1BR0U=' });
  const methods = service.calls.map((call) => call.method);
  // The blank start page goes; the MAX page gets the size the owner's screen shows.
  assert.deepEqual(service.calls.find((call) => call.method === 'Target.closeTarget')?.params, { targetId: 'blank' });
  assert.deepEqual(service.calls.find((call) => call.method === 'Emulation.setDeviceMetricsOverride')?.params, {
    width: 760,
    height: 750,
    deviceScaleFactor: 1,
    mobile: false,
  });
  assert.ok(methods.indexOf('Page.navigate') > methods.indexOf('Emulation.setDeviceMetricsOverride'));
  // The phone button is pressed like a mouse would, then the number typed into the field.
  const mouse = service.calls.filter((call) => call.method === 'Input.dispatchMouseEvent').map((call) => call.params);
  assert.deepEqual(
    mouse.map((event) => [event.type, event.x, event.y]),
    [
      ['mouseMoved', 100, 201],
      ['mousePressed', 100, 201],
      ['mouseReleased', 100, 201],
    ],
  );
  assert.deepEqual(service.calls.find((call) => call.method === 'Input.insertText')?.params, {
    text: '+79000000000',
  });
  assert.ok(
    service.calls.filter((call) => call.method.startsWith('Input.')).every((call) => call.sessionId === 'page'),
  );

  service.calls.length = 0;
  await login.input('owner', 'account', attempt, { kind: 'key', value: 'Enter' });
  await login.input('owner', 'account', attempt, { kind: 'scroll', delta_y: 300 });
  assert.deepEqual(
    service.calls.map((call) => [call.method, call.params.type, call.params.key ?? call.params.deltaY]),
    [
      ['Input.dispatchKeyEvent', 'keyDown', 'Enter'],
      ['Input.dispatchKeyEvent', 'keyUp', 'Enter'],
      ['Input.dispatchMouseEvent', 'mouseWheel', 300],
    ],
  );
  await assert.rejects(
    login.input('owner', 'account', attempt, { kind: 'click', x: 761, y: 0 }),
    (error) => error instanceof ApiError && error.code === 'invalid_max_browser_input',
  );
  await assert.rejects(
    login.input('owner', 'account', attempt, { kind: 'key', value: 'constructor' }),
    (error) => error instanceof ApiError && error.code === 'invalid_max_browser_input',
  );

  // Signed in: the session is taken and the connection, and with it the browser, closes.
  signedIn = true;
  const closed = once(service.sockets[0]!, 'close');
  assert.deepEqual(await login.frame('owner', 'account', attempt), {
    stage: 'done',
    profile: { token, viewer_id: '987654321' },
  });
  await closed;
  await assert.rejects(
    login.frame('owner', 'account', attempt),
    (error) => error instanceof ApiError && error.code === 'max_browser_expired',
  );
});

test('a browser that goes away ends the login with a message to open it again', async (t) => {
  const service = await fakeBrowser(
    t,
    browser(() => false),
  );
  const login = new MaxWebLogin(service.path, present);
  t.after(() => login.close());
  const { attempt } = login.start('owner', 'account', '+79000000000');
  assert.equal((await ready(login, attempt)).stage, 'waiting');
  service.sockets[0]!.destroy();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(
    login.frame('owner', 'account', attempt),
    (error) => error instanceof ApiError && error.code === 'max_browser_failed',
  );
});

test('a browser service that cannot be reached fails the login instead of hanging', async () => {
  const login = new MaxWebLogin('/nonexistent/browser.sock', present);
  const { attempt } = login.start('owner', 'account', '+79000000000');
  await assert.rejects(
    ready(login, attempt),
    (error) => error instanceof ApiError && error.code === 'max_browser_failed',
  );
});

test('the browser service starts its screen at the size the panel clicks on', () => {
  const launcher = readFileSync('installer/max-browser', 'utf8');
  assert.match(launcher, new RegExp(`^WIDTH=${width} HEIGHT=${height}$`, 'm'));
});

test('frames on their way when the login ends get the end of the session, not a browser failure', async (t) => {
  let hold = false;
  let signedIn = false;
  const usual = browser(() => signedIn);
  // A screenshot that never comes, as on a board too busy to answer.
  const service = await fakeBrowser(t, (call, emit) =>
    call.method === 'Page.captureScreenshot' && hold ? new Promise(() => undefined) : usual(call, emit),
  );
  const login = new MaxWebLogin(service.path, present);
  t.after(() => login.close());
  const { attempt } = login.start('owner', 'account', '+79000000000');
  assert.equal((await ready(login, attempt)).stage, 'waiting');
  // The first frame is still waiting for its screenshot when the second finds the session.
  hold = true;
  const first = login.frame('owner', 'account', attempt);
  await new Promise((resolve) => setTimeout(resolve, 20));
  signedIn = true;
  assert.equal((await login.frame('owner', 'account', attempt)).stage, 'done');
  await assert.rejects(first, (error) => error instanceof ApiError && error.code === 'max_browser_expired');
});

test('reopening the browser waits for the previous one to quit instead of failing', async (t) => {
  const service = await fakeBrowser(
    t,
    browser(() => false),
    3,
  );
  const login = new MaxWebLogin(service.path, present, { attempts: 5, pause: 10, dropped: 2000 });
  t.after(() => login.close());
  const { attempt } = login.start('owner', 'account', '+79000000000');
  assert.equal((await ready(login, attempt)).stage, 'waiting');
  assert.equal(service.sockets.length, 1);
});

test('a browser service that keeps dropping the connection fails the login in the end', async (t) => {
  const service = await fakeBrowser(
    t,
    browser(() => false),
    100,
  );
  const login = new MaxWebLogin(service.path, present, { attempts: 3, pause: 10, dropped: 2000 });
  t.after(() => login.close());
  const { attempt } = login.start('owner', 'account', '+79000000000');
  await assert.rejects(
    ready(login, attempt),
    (error) => error instanceof ApiError && error.code === 'max_browser_failed',
  );
});
