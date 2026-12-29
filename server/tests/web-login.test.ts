import { Accounts } from '../core/accounts.js';
import { Engines } from '../core/engine.js';
import { Registry } from '../core/registry.js';
import { Jobs } from '../core/jobs.js';
import { Nodes } from '../core/nodes.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebLogin, height, width } from '../core/web-login.js';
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

async function ready(login: WebLogin, attempt: string) {
  for (let i = 0; i < 100; i++) {
    const frame = await login.frame('owner', 'account', attempt);
    if (frame.stage !== 'loading') return frame;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('The browser did not get ready');
}

test('the browser login says what to install when the device has no browser', () => {
  const login = new WebLogin('/nonexistent.sock', () => ['/nonexistent/Xvfb', '/nonexistent/chromium']);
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
  const login = new WebLogin(service.path, present);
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
  const login = new WebLogin(service.path, present);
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
  const login = new WebLogin('/nonexistent/browser.sock', present);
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
  const login = new WebLogin(service.path, present);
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
  const login = new WebLogin(service.path, present, { attempts: 5, pause: 10, dropped: 2000 });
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
  const login = new WebLogin(service.path, present, { attempts: 3, pause: 10, dropped: 2000 });
  t.after(() => login.close());
  const { attempt } = login.start('owner', 'account', '+79000000000');
  await assert.rejects(
    ready(login, attempt),
    (error) => error instanceof ApiError && error.code === 'max_browser_failed',
  );
});

test('Mail.ru fills the official form once, verifies Cloud and saves only the two session cookies', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openflux-mailru-login-'));
  const registry = new Registry(root);
  const jobs = new Jobs(registry);
  const nodes = new Nodes(registry, new Engines(root), jobs);
  const fallback = browser(() => false);
  let signedIn = false;
  let accepted = false;
  const service = await fakeBrowser(t, (call, emit) => {
    if (call.method === 'Runtime.evaluate') {
      const expression = String(call.params.expression);
      assert.match(expression, /https:\/\/id\.vk\.ru/);
      assert.match(expression, /window === top/);
      assert.doesNotMatch(expression, /EXAMPLE_PASSWORD/);
      return { result: { objectId: expression.includes('#email') ? 'email' : 'password' } };
    }
    if (call.method === 'Runtime.callFunctionOn') return { result: { value: true } };
    if (call.method === 'Network.getCookies') {
      assert.deepEqual(call.params.urls, ['https://cloud.mail.ru/home/']);
      const attrs = { path: '/', expires: -1 };
      const cookies = [
        { ...attrs, domain: '.other.test', name: 'Mpop', value: 'foreign' },
        { ...attrs, domain: '.mail.ru', name: 'Mpop', value: 'expired', expires: 1000 },
        { ...attrs, domain: '.mail.ru', name: 'Mpop', value: 'invalid;cookie' },
        { ...attrs, domain: '.mail.ru', name: 'other', value: 'unrelated' },
      ];
      if (signedIn)
        cookies.push(
          { ...attrs, domain: '.mail.ru', name: 'Mpop', value: 'session' },
          { ...attrs, domain: '.cloud.mail.ru', name: 'sdcs', value: 'cloud' },
        );
      return { cookies };
    }
    return fallback(call, emit);
  });
  let now = 100;
  const login = new WebLogin(
    service.path,
    present,
    undefined,
    async (input, init) => {
      assert.equal(String(input), 'https://cloud.mail.ru/api/v2/tokens/csrf');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('cookie'), 'Mpop=session; sdcs=cloud');
      return Response.json(accepted ? { body: { token: 'csrf' }, email: 'example@mail.ru' } : { status: 403 }, {
        status: accepted ? 200 : 403,
      });
    },
    () => now,
  );
  const accounts = new Accounts(registry, nodes, jobs, () => true, undefined, login);
  t.after(() => {
    accounts.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  const account = accounts.create('mailru', 'Test').id;
  const path = join(registry.layout.accountDirectory(account), 'mailru.json');
  accounts.setMailru(account, '.mail.ru\tTRUE\t/\tTRUE\t0\tMpop\tprevious');
  const credentials = { email: 'example@mail.ru', password: 'EXAMPLE_PASSWORD' };
  const { attempt } = accounts.startMailruWeb('owner', account, credentials);
  const frame = async (id: string) => {
    for (let i = 0; i < 100; i++) {
      const result = await accounts.frameWeb('owner', 'mailru', account, id);
      if (result.stage !== 'loading') return result;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw Error('browser not ready');
  };
  assert.throws(() => login.start('other', 'max', '+79000000000'), /уже используется/);
  await assert.rejects(accounts.frameWeb('other', 'mailru', account, attempt), /истёк/);
  await assert.rejects(accounts.frameWeb('owner', 'max', account, attempt), /другому сервису/);
  assert.equal((await frame(attempt)).stage, 'waiting');
  assert.equal(
    service.calls.find((c) => c.method === 'Page.navigate')?.params.url,
    'https://account.mail.ru/login?project=cloud&type=login&success_redirect=https%3A%2F%2Fcloud.mail.ru%2Fhome%2F&lang=ru',
  );
  assert.deepEqual(
    service.calls
      .filter((c) => c.method === 'Runtime.callFunctionOn')
      .map((c) => [c.params.objectId, c.params.arguments]),
    [
      ['email', [{ value: credentials.email }]],
      ['password', [{ value: credentials.password }]],
    ],
  );
  signedIn = true;
  for (let i = 1; i <= 3; i++) {
    assert.deepEqual(await accounts.frameWeb('owner', 'mailru', account, attempt), { stage: 'loading' });
    now += 3000 * i;
  }
  await assert.rejects(frame(attempt), /HTTP 403/);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { Mpop: 'previous' });
  signedIn = false;
  service.calls.length = 0;
  const manual = accounts.startMailruWeb('owner', account);
  assert.equal((await frame(manual.attempt)).stage, 'waiting');
  signedIn = true;
  assert.deepEqual(await accounts.frameWeb('owner', 'mailru', account, manual.attempt), { stage: 'loading' });
  accepted = true;
  now += 3000;
  assert.deepEqual(await frame(manual.attempt), { stage: 'done' });
  assert.ok(!service.calls.some((c) => c.method === 'Runtime.callFunctionOn'));
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { Mpop: 'session', sdcs: 'cloud' });
  assert.doesNotMatch(JSON.stringify(accounts.list()), /Mpop|sdcs|EXAMPLE_PASSWORD/);
  await assert.rejects(frame(manual.attempt), /истёк/);
});

test('Mail.ru rereads cookies after a delayed Cloud redirect, without sending the password again', async (t) => {
  const fallback = browser(() => false);
  let now = 0;
  let state = 'anonymous';
  const service = await fakeBrowser(t, (call, emit) => {
    if (call.method !== 'Network.getCookies') return fallback(call, emit);
    const attrs = { path: '/', expires: -1, domain: '.mail.ru' };
    const cookies = state === 'anonymous' ? [] : [{ ...attrs, name: 'Mpop', value: state }];
    if (state === 'active') cookies.push({ ...attrs, name: 'sdcs', value: 'cloud' });
    return { cookies };
  });
  const requests: string[] = [];
  const login = new WebLogin(
    service.path,
    present,
    undefined,
    async (_, init) => {
      requests.push(new Headers(init?.headers).get('cookie') ?? '');
      return requests.length === 1 ? new Response(null, { status: 403 }) : Response.json({ body: { token: 'csrf' } });
    },
    () => now,
  );
  t.after(() => login.close());
  const { attempt } = login.startMailru('owner', 'account');
  const frame = () => login.frame('owner', 'account', attempt, 'mailru');
  for (let i = 0; i < 100 && (await frame()).stage === 'loading'; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  state = 'pending';
  assert.equal((await frame()).stage, 'loading');
  assert.equal(requests.length, 0);
  now = 3100;
  assert.equal((await frame()).stage, 'loading');
  assert.equal(requests.length, 1);
  state = 'active';
  now = 3200;
  assert.equal((await frame()).stage, 'loading');
  assert.equal(requests.length, 1);
  now = 6300;
  const result = await frame();
  assert.equal(result.stage, 'done');
  assert.deepEqual(requests, ['Mpop=pending', 'Mpop=active; sdcs=cloud']);
  assert.ok('cookies' in result && !result.cookies.includes('pending'));
});

test('Mail.ru opens Cloud once if the service returns to the inbox and waits for Cloud cookies', async (t) => {
  const fallback = browser(() => false);
  let now = 0;
  let cloud = false;
  const service = await fakeBrowser(t, (call, emit) => {
    if (call.method === 'Page.navigate') {
      cloud = call.params.url === 'https://cloud.mail.ru/home/';
      emit('Page.frameNavigated', {
        frame: { url: cloud ? 'https://cloud.mail.ru/home/' : 'https://auth.mail.ru/inbox' },
      });
      emit('Page.frameNavigated', { frame: { parentId: 'main', url: 'https://id.vk.ru/auth' } });
    }
    if (call.method === 'Network.getCookies') {
      const attrs = { path: '/', expires: -1 };
      const cookies = [{ ...attrs, name: 'Mpop', value: 'mail', domain: '.mail.ru' }];
      if (cloud) cookies.push({ ...attrs, name: 'sdcs', value: 'cloud', domain: '.cloud.mail.ru' });
      return { cookies };
    }
    return fallback(call, emit);
  });
  const requests: string[] = [];
  const login = new WebLogin(
    service.path,
    present,
    undefined,
    async (_, init) => {
      requests.push(new Headers(init?.headers).get('cookie') ?? '');
      return Response.json({ body: { token: 'csrf' } });
    },
    () => now,
  );
  t.after(() => login.close());
  const { attempt } = login.startMailru('owner', 'account');
  const frame = () => login.frame('owner', 'account', attempt, 'mailru');
  for (let i = 0; i < 100 && !cloud; i++) {
    assert.equal((await frame()).stage, 'loading');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(cloud, true);
  assert.deepEqual(requests, []);
  now = 3100;
  assert.equal((await frame()).stage, 'done');
  assert.deepEqual(requests, ['Mpop=mail; sdcs=cloud']);
  assert.equal(service.calls.filter((c) => c.method === 'Page.navigate').length, 2);
});
