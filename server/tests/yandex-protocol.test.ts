import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session, parseCookies, cookiesText, safeUrl, scriptJson, revokeCurrent } from '../core/yandex/session.js';
import { YandexLogin } from '../core/yandex/login.js';
import { Resources, type Resource } from '../core/yandex/resources.js';
import { parseOwn } from '../core/json.js';
import { ApiError } from '../core/errors.js';
const cookies = '#HttpOnly_.yandex.ru\tTRUE\t/\tTRUE\t2000000000\tSession_id\tSECRET-COOKIE\n';
const user = { uid: '123', login: 'test', name: 'Test' };
const wait = async (test: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (test()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail('Timed out');
};
test('cookie scope, host-only, HttpOnly, expiration, unsafe redirects and sanitized errors', async () => {
  const jar = parseCookies(cookies + 'disk.yandex.ru\tFALSE\t/client\tTRUE\t0\tlocal\tprivate\n');
  assert.match(cookiesText(jar), /#HttpOnly_\.yandex.ru/);
  assert.ok(!jar.getCookieStringSync('https://other.disk.yandex.ru/client').includes('local='));
  assert.ok(!jar.getCookieStringSync('https://yandex.ru.evil.test/').includes('SECRET'));
  assert.ok(!jar.getCookieStringSync('http://disk.yandex.ru/').includes('SECRET'));
  for (const bad of [
    'http://yandex.ru',
    'https://yandex.ru.evil.test',
    'https://u:p@yandex.ru',
    'https://yandex.ru:444',
  ])
    assert.equal(safeUrl(bad), false);
  const calls: string[] = [];
  const session = new Session(jar, async (input) => {
    calls.push(String(input));
    return new Response('', { status: 302, headers: { Location: 'https://evil.test/SECRET' } });
  });
  await assert.rejects(
    session.request('https://disk.yandex.ru/'),
    (e) => e instanceof Error && !e.message.includes('SECRET'),
  );
  assert.equal(calls.length, 1);
  assert.throws(
    () => scriptJson('<script id="x">SECRET</script>', 'x'),
    (e) => e instanceof Error && !e.message.includes('SECRET'),
  );
  assert.throws(() => parseCookies(cookies.replace('Session_id', 'other')));
});
test('cross-origin redirect drops POST body and CSRF headers; cancellation cannot refill cookie jar', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const session = new Session(parseCookies(cookies), async (input, init) => {
    calls.push({ url: String(input), init });
    return calls.length === 1
      ? new Response('', { status: 307, headers: { Location: 'https://docs.yandex.ru/' } })
      : new Response('ok');
  });
  await session.request('https://disk.yandex.ru/', { secret: 'BODY' }, { headers: { 'X-CSRF-Token': 'CSRF' } });
  assert.equal(calls[1]!.init!.body, undefined);
  assert.equal((calls[1]!.init!.headers as Record<string, string>)['X-CSRF-Token'], undefined);
  const abort = new AbortController();
  let release!: () => void;
  const late = new Session(undefined, async () => {
    await new Promise<void>((r) => (release = r));
    return new Response('ok', { headers: { 'Set-Cookie': 'Session_id=SECRET; Domain=yandex.ru; Secure' } });
  });
  const pending = late.request('https://yandex.ru/', undefined, { signal: abort.signal });
  abort.abort();
  late.clear();
  release();
  await assert.rejects(pending);
  assert.equal(late.jar.getCookieStringSync('https://yandex.ru/'), '');
});
test('Netscape export preserves Max-Age and excludes deleted cookies', () => {
  const jar = parseCookies(cookies);
  jar.setCookieSync('short=lifetime; Max-Age=120; Secure', 'https://yandex.ru/');
  jar.setCookieSync('removed=SECRET; Max-Age=0; Secure', 'https://yandex.ru/');
  const text = cookiesText(jar);
  assert.ok(!text.includes('removed'));
  const expiry = Number(
    text
      .split('\n')
      .find((line) => line.includes('\tshort\t'))!
      .split('\t')[4],
  );
  assert.ok(expiry > Date.now() / 1000 && expiry < Date.now() / 1000 + 121);
});
function loginFixture(ttl = 1000, verify = () => {}) {
  const session = new Session();
  let finished = false;
  session.request = async (url) => {
    if (url.endsWith('get_session')) {
      for (const c of parseCookies(cookies).getCookiesSync('https://yandex.ru/'))
        session.jar.setCookieSync(c, 'https://yandex.ru/');
      return '{}';
    }
    return '__CSRF__ = "SECRET-CSRF"';
  };
  session.json = async (url, data) => {
    if (url.endsWith('password/submit')) return { track_id: 'SECRET-TRACK', csrf_token: 'SECRET-TRACK-CSRF' };
    if (url.endsWith('code/status')) {
      assert.deepEqual(data, { track_id: 'SECRET-TRACK', csrf_token: 'SECRET-TRACK-CSRF' });
      return finished ? { state: 'otp_auth_finished', trackId: 'SECRET-TRACK' } : { state: 'waiting' };
    }
    return { link: 'https://passport.yandex.ru/am/push/qrsecure?magic=SECRET-LINK' };
  };
  session.diskConfig = async () => ({ userCurrent: { ...user, auth: true }, skExternal: 'secret' });
  const manager = new YandexLogin(
    verify,
    () => true,
    () => session,
    async () => '<svg/>',
    ttl,
    5,
    0,
  );
  const attempt = manager.start('owner');
  return {
    manager,
    session,
    id: attempt.attempt_id,
    finish: () => {
      finished = true;
    },
  };
}
test('login belongs to panel session; identity requires explicit acceptance; secrets are cleared', async (t) => {
  const f = loginFixture();
  t.after(() => f.manager.close());
  await wait(() => f.manager.status('owner', f.id).state === 'waiting');
  assert.throws(() => f.manager.status('other', f.id));
  assert.throws(() => f.manager.cancel('other', f.id));
  assert.throws(() => f.manager.start('other'));
  assert.throws(() => f.manager.accept('other', f.id, () => {}));
  f.finish();
  await wait(() => f.manager.status('owner', f.id).state === 'confirmed');
  assert.deepEqual(f.manager.status('owner', f.id).user, user);
  assert.ok(!JSON.stringify(f.manager.status('owner', f.id)).includes('SECRET'));
  let saved = false;
  f.manager.accept('owner', f.id, (session, who) => {
    assert.equal(who.uid, '123');
    assert.match(cookiesText(session.jar), /SECRET-COOKIE/);
    saved = true;
  });
  assert.equal(saved, true);
  assert.equal(f.session.jar.getCookieStringSync('https://yandex.ru/'), '');
});
test('cancel, expiration without polling, wrong identity and late responses destroy login cookies', async (t) => {
  const f = loginFixture(80);
  t.after(() => f.manager.close());
  f.finish();
  await wait(() => f.manager.status('owner', f.id).state === 'confirmed');
  // Observe the jar, not status(): an early interval tick may need one more cycle.
  await wait(() => f.session.jar.getCookieStringSync('https://yandex.ru/') === '');
  assert.equal(f.session.jar.getCookieStringSync('https://yandex.ru/'), '');
  assert.equal(f.manager.status('owner', f.id).state, 'expired');
  const g = loginFixture();
  t.after(() => g.manager.close());
  g.finish();
  await wait(() => g.manager.status('owner', g.id).state === 'confirmed');
  g.manager.cancelOwner('owner');
  assert.equal(g.session.jar.getCookieStringSync('https://yandex.ru/'), '');
  const h = loginFixture(1000, () => {
    throw Error('SECRET');
  });
  t.after(() => h.manager.close());
  h.finish();
  await wait(() => h.manager.status('owner', h.id).state === 'error');
  assert.ok(!JSON.stringify(h.manager.status('owner', h.id)).includes('SECRET'));
});
test('busy node operation does not destroy a confirmed login before acceptance can be retried', async (t) => {
  const f = loginFixture();
  t.after(() => f.manager.close());
  f.finish();
  await wait(() => f.manager.status('owner', f.id).state === 'confirmed');
  assert.throws(() =>
    f.manager.accept('owner', f.id, () => {
      throw new ApiError(409, 'nodes_busy', 'Busy');
    }),
  );
  assert.equal(f.manager.status('owner', f.id).state, 'confirmed');
  assert.match(cookiesText(f.session.jar), /SECRET-COOKIE/);
  f.manager.accept('owner', f.id, () => true);
  assert.equal(f.session.jar.getCookieStringSync('https://yandex.ru/'), '');
});
test('Telemost verifies independent guest and retains known resource on failure; API date is not URL expiry', async () => {
  const owner = new Session(),
    guest = new Session();
  let allow = true;
  const known: Partial<Resource>[] = [];
  owner.json = async (url) =>
    url.endsWith('/users/me')
      ? user
      : { uri: 'https://telemost.yandex.ru/j/12345678901234', room_id: 'room', expiration_time: 1000 };
  guest.json = async (_url, _body, options) => {
    assert.equal(options?.headers?.['X-Uid'], undefined);
    assert.equal(guest.jar.getCookieStringSync('https://yandex.ru/'), '');
    return {
      room_id: 'room',
      peer_id: 'peer',
      session_id: 'SECRET',
      credentials: 'SECRET',
      conference_state: { access_level: allow ? 'PUBLIC' : 'PRIVATE' },
      client_configuration: { media_server_url: 'wss://media.yandex.net/' },
    };
  };
  const resources = new Resources(
    owner,
    user,
    (_step, result) => {
      if (result) known.push(result);
    },
    () => guest,
  );
  const result = await resources.create('telemost', 'test');
  assert.equal(result.api_expiration_at, 1);
  assert.ok(!JSON.stringify(result).includes('SECRET'));
  allow = false;
  await assert.rejects(resources.create('telemost', 'test'));
  assert.equal(known.at(-1)?.url, result.url);
});
test('document creation verifies publication; known path survives failure', async () => {
  const owner = new Session();
  let publicAccess = true;
  const known: Partial<Resource>[] = [];
  owner.diskConfig = async () => ({
    userCurrent: user,
    config: { sk: 'SECRET', skExternal: 'SECRET', idClient: 'SECRET' },
  });
  owner.request = async (url) =>
    '<script id="client-config">' +
    JSON.stringify(
      url.includes('/editnew/') ? { resource_path: '/disk/test.docx' } : { editorParams: { idDoc: 'a'.repeat(24) } },
    ) +
    '</script>';
  owner.json = async () => ({
    meta: {
      resource_id: '123:456',
      short_url: 'https://disk.yandex.ru/i/test',
      office_access_state: publicAccess ? 'all' : 'private',
    },
  });
  const r = new Resources(owner, user, (_step, value) => {
    if (value) known.push(value);
  });
  assert.match((await r.create('vyandex', 'test')).url, /docs.yandex.ru/);
  publicAccess = false;
  await assert.rejects(r.create('vyandex', 'test'));
  assert.equal(known.at(-1)?.path, '/disk/test.docx');
});
test('Boards requires anonymous editing, guest token and initial slide, and rejects private API errors', async () => {
  const owner = new Session(),
    guest = new Session();
  const board = 'a'.repeat(32);
  let bad = false;
  // The board as the stubbed service stores it; the panel's requests change its access.
  const presentation: { hash: string; access_type: number; properties: Record<string, unknown>; items: string } = {
    hash: board,
    access_type: 10,
    properties: {},
    items: Buffer.from(JSON.stringify([{ hash: 'slide' }])).toString('base64'),
  };
  owner.request = guest.request = async () => '';
  const api = (isGuest: boolean) => async (_url: string, body?: Record<string, unknown>) => {
    const content = parseOwn<{ access_type?: number; properties?: Record<string, unknown> }>(
      Buffer.from(String(body!.content), 'base64').toString(),
    );
    if (body!.action === 'init-csrf') return { csrf: 'SECRET' };
    if (body!.action === 'get-self-info') return { result: { login: 'test@yandex.ru' } };
    if (body!.action === 'make-whiteboard') return { hash: board };
    if (body!.action === 'update-dashboard-presentation' || body!.action === 'grant-permissions') {
      if (content.access_type !== undefined) presentation.access_type = content.access_type;
      Object.assign(presentation.properties, content.properties);
    }
    if (body!.action === 'get-whiteboard-info')
      return {
        presentation: {
          ...presentation,
          properties: { ...presentation.properties, ...(isGuest && bad ? { guest_role: 2 } : {}) },
        },
        has_authenticated_account: !isGuest,
        participant: { presentation: board, additional: { guest: isGuest } },
        socket_servers: [{ ip: 'server.yandex.ru' }],
      };
    return { result: true };
  };
  owner.json = api(false);
  guest.json = api(true);
  const resources = new Resources(
    owner,
    user,
    () => {},
    () => guest,
  );
  assert.equal((await resources.create('boards', 'test')).url, 'https://boards.yandex.ru/whiteboard/?hash=' + board);
  bad = true;
  await assert.rejects(resources.create('boards', 'test'));
});
test('logout revokes only current session and verifies original cookies with independent client', async () => {
  let loggedOut = false;
  const calls: string[] = [];
  const session = new Session(parseCookies(cookies), async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/passport/?')) {
      loggedOut = true;
      assert.ok(!url.includes('all_sessions'));
      return new Response('ok');
    }
    return new Response(
      '<script id="preloaded-data">' + JSON.stringify({ userCurrent: { auth: !loggedOut } }) + '</script>',
    );
  });
  assert.equal(await revokeCurrent(session, '123'), true);
  assert.equal(calls.length, 2);
  assert.match(cookiesText(session.jar), /SECRET-COOKIE/);
  session.clear();
});
