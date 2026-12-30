/**
 * A demo panel for the user guide screenshots: every API answer is mocked, so no real device,
 * account, key or link appears in the pictures. Times are counted from {@link NOW}, which the
 * guide scenario also sets as the browser clock: the same scenario gives the same pictures.
 */
import type { Page } from '@playwright/test';
import QRCode from 'qrcode';
import type { AccountSummary, JobRecord, ManagedNode, NodeCheck, NodeLogEntry } from '../../shared/models';
import { parseListQuery, selectJobs, selectNodeEvents } from '../../shared/panel-lists';
import { nodeListReply, nodeListUrl } from '../tests/node-list-fixture';
import { accountReply, accountsUrl } from '../tests/panel-list-fixture';

/** The browser clock of every screenshot. */
export const NOW = new Date('2026-12-01T12:00:00+03:00');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const check = (status: NodeCheck['status'], minutes: number, failures = 0, restarts = 0): NodeCheck => ({
  status,
  checked_at: ago(minutes),
  next_at: ago(minutes - 15),
  failures,
  restarts,
});
function node(n: number, name: string, transport: string, extra: Partial<ManagedNode> = {}): ManagedNode {
  return {
    id: String(n).repeat(32),
    name,
    transport,
    desired_state: 'running',
    created_at: ago(60 * 24 * (10 - n)),
    updated_at: ago(60),
    engine_version: 'v0.18.0',
    mode: 'l3',
    lifecycle: 'ready',
    service: 'active',
    enabled: true,
    blocked: false,
    last_error: null,
    check: check('healthy', 3 + n),
    ...extra,
  };
}
export const demoNodes = [
  node(1, 'Телефон — встреча', 'telemost'),
  node(2, 'Ноутбук — доска', 'boards', { check: check('traffic_active', 2) }),
  node(3, 'Документ Яндекса', 'vyandex', { check: check('restarted', 9, 0, 1) }),
  node(4, 'Облако Mail.ru', 'mailru', { mode: 'l4' }),
  node(5, 'Комната Cups', 'cupsonline', { check: check('probe_failed', 6, 1) }),
  node(6, 'Резерв — MAX', 'oneme', { service: 'inactive', enabled: false, desired_state: 'stopped', check: undefined }),
];
export const deletedNode = node(7, 'Старая встреча', 'telemost', {
  lifecycle: 'deleted',
  service: 'inactive',
  enabled: false,
  desired_state: 'stopped',
  check: undefined,
});
/** The node the guide opens. */
export const mainNode = demoNodes[0]!;

const linked = (...nodes: ManagedNode[]) => nodes.map((n) => ({ id: n.id, name: n.name, deleted: false }));
export const demoAccounts: AccountSummary[] = [
  {
    id: 'y'.repeat(32),
    provider: 'yandex',
    name: 'Мой Яндекс',
    signed_in: true,
    user: { login: 'demo.user', name: 'Демо', uid: '1' },
    nodes: [demoNodes[0]!.id, demoNodes[1]!.id, demoNodes[2]!.id],
    linked_nodes: linked(demoNodes[0]!, demoNodes[1]!, demoNodes[2]!),
  },
  {
    id: 'm'.repeat(32),
    provider: 'mailru',
    name: 'Облако',
    configured: true,
    nodes: [demoNodes[3]!.id],
    linked_nodes: linked(demoNodes[3]!),
  },
  {
    id: 'c'.repeat(32),
    provider: 'cups',
    name: 'All Cups',
    configured: true,
    nodes: [demoNodes[4]!.id],
    linked_nodes: linked(demoNodes[4]!),
  },
  {
    id: 's'.repeat(32),
    provider: 'max',
    name: 'MAX · 0001',
    configured: true,
    viewer_id: '100200300',
    nodes: [demoNodes[5]!.id],
    linked_nodes: linked(demoNodes[5]!),
  },
  {
    id: 't'.repeat(32),
    provider: 'max',
    name: 'MAX · 0002',
    configured: true,
    viewer_id: '100200301',
    nodes: [],
    linked_nodes: [],
  },
];
export const yandexAccount = demoAccounts[0]!;

function job(n: number, kind: string, state: JobRecord['state'], minutes: number, target: Partial<JobRecord> = {}) {
  return {
    id: String(n).padStart(32, 'j'),
    kind,
    state,
    progress: state === 'succeeded' ? 'done' : state === 'failed' ? 'start_failed' : 'working',
    created_at: ago(minutes + 1),
    updated_at: ago(minutes),
    ...target,
  } satisfies JobRecord;
}
const demoJobs: JobRecord[] = [
  job(1, 'node.watchdog', 'succeeded', 9, { node_id: demoNodes[2]!.id }),
  job(2, 'node.start', 'succeeded', 40, { node_id: mainNode.id }),
  job(3, 'node.stop', 'succeeded', 55, { node_id: demoNodes[5]!.id }),
  job(4, 'node.create', 'succeeded', 70, { node_id: demoNodes[4]!.id }),
  job(5, 'yandex.resource', 'succeeded', 75, { account_id: yandexAccount.id, own: false }),
  job(6, 'node.create', 'succeeded', 120, { node_id: mainNode.id }),
  job(7, 'system.prepare-l3', 'succeeded', 180),
  job(8, 'engine.install', 'succeeded', 190),
];
const nodeEvents: JobRecord[] = [
  job(11, 'node.start', 'succeeded', 40, { node_id: mainNode.id }),
  job(12, 'node.stop', 'succeeded', 42, { node_id: mainNode.id }),
  job(13, 'node.configure', 'succeeded', 60, { node_id: mainNode.id }),
  job(6, 'node.create', 'succeeded', 120, { node_id: mainNode.id }),
];
const serviceLog: NodeLogEntry[] = [
  { time: ago(118), priority: 6, message: 'OpenFlux v0.18.0 запущен, транспорт telemost' },
  { time: ago(118), priority: 6, message: 'Подключение к встрече…' },
  { time: ago(117), priority: 6, message: 'Туннель готов, ожидание клиентов' },
  { time: ago(64), priority: 4, message: 'Соединение с сервисом прервано, переподключение' },
  { time: ago(63), priority: 6, message: 'Туннель готов, ожидание клиентов' },
  { time: ago(5), priority: 6, message: 'Клиент подключился' },
];

export interface DemoState {
  /** OpenFlux installed on the device. */
  engine: boolean;
  l3: boolean;
  accounts: AccountSummary[];
  nodes: ManagedNode[];
  watchdog: boolean;
}
export const freshPanel = (): DemoState => ({ engine: false, l3: false, accounts: [], nodes: [], watchdog: true });
export const workingPanel = (): DemoState => ({
  engine: true,
  l3: true,
  accounts: demoAccounts,
  nodes: demoNodes,
  watchdog: true,
});

const qr = (text: string) => QRCode.toDataURL(text, { margin: 1, width: 280 });

/**
 * Answers every request of the panel UI for the given state. Returns the requests nothing here
 * answers: the scenario fails on them, so that the real preview server never shows up in a picture.
 */
export async function mockPanel(page: Page, state: DemoState) {
  const json = (body: unknown) => ({ json: body });
  const unanswered: string[] = [];
  // Registered first, so every route below takes precedence over it.
  await page.route('**/api/**', (r) => {
    unanswered.push(r.request().method() + ' ' + new URL(r.request().url()).pathname);
    return r.fulfill({ status: 404, json: { error: 'not in the demo' } });
  });
  await page.route('**/api/session', (r) =>
    r.fulfill(json({ logged_in: true, password_set: true, csrf: 'a'.repeat(64) })),
  );
  // Like the panel: only the list with filters knows about deleted nodes.
  await page.route(nodeListUrl, (r) =>
    nodeListReply(r, [
      ...state.nodes,
      ...(state.nodes.length && new URL(r.request().url()).search ? [deletedNode] : []),
    ]),
  );
  await page.route('**/api/nodes/deleted', (r) => r.fulfill(json({ nodes: state.nodes.length ? [deletedNode] : [] })));
  await page.route(/\/api\/nodes\/\w+\/events\?/, (r) => {
    const url = new URL(r.request().url());
    return r.fulfill(
      json(selectNodeEvents(nodeEvents, parseListQuery('journal', Object.fromEntries(url.searchParams)))),
    );
  });
  await page.route(/\/api\/nodes\/\w+\/log(\?.*)?$/, (r) => r.fulfill(json({ entries: serviceLog })));
  await page.route(/\/api\/nodes\/\w+\/share$/, async (r) =>
    r.fulfill(json({ link: 'openflux://demo', qr: await qr('openflux://demo-profile-for-the-user-guide') })),
  );
  await page.route(/\/api\/nodes\/\w{32}$/, (r) =>
    r.fulfill(
      json({
        settings: {
          account_id: yandexAccount.id,
          transport: 'telemost',
          url: 'https://telemost.yandex.ru/j/00000000000000',
          mode: 'l3',
        },
      }),
    ),
  );
  await page.route(accountsUrl, (r) => accountReply(r, state.accounts));
  await page.route(/\/api\/jobs(\?.*)?$/, (r) => {
    if (r.request().method() !== 'GET') return r.fulfill(json({ id: 'n'.repeat(32) }));
    const url = new URL(r.request().url());
    const jobs = state.nodes.length ? demoJobs : [];
    return r.fulfill(
      json(
        url.search
          ? selectJobs(jobs, parseListQuery('jobs', Object.fromEntries(url.searchParams)), state.nodes, state.accounts)
          : { jobs },
      ),
    );
  });
  await page.route('**/api/engines', (r) =>
    r.fulfill(
      json({
        installed: state.engine ? [{ version: 'v0.18.0', architecture: 'arm64' }] : [],
        supported: ['v0.18.0'],
        sources: { 'v0.18.0': 'OpenFluxTeam/OpenFlux' },
        can_build: true,
        architecture: 'arm64',
      }),
    ),
  );
  await page.route('**/api/setup', (r) =>
    r.fulfill(
      json({
        available: true,
        cap_net_raw: state.l3,
        rule: state.l3,
        persistent: state.l3,
        monitoring: state.l3,
        ready: state.l3,
        egress_ip: '192.168.1.50',
        checked_at: ago(30),
        boot_id: 'demo',
      }),
    ),
  );
  await page.route('**/api/metrics', (r) =>
    r.fulfill(
      json({
        measured_at: NOW.toISOString(),
        stale: false,
        errors: [],
        system: { name: 'Armbian 26.11 trixie', architecture: 'arm64', kernel: '6.12', cpu_count: 4 },
        uptime_seconds: 3 * 86400 + 4 * 3600,
        cpu_percent: 9.5,
        load_average: [0.31, 0.27, 0.22],
        memory: { total: 1_000_000_000, used: 420_000_000, available: 580_000_000 },
        swap: { total: 0, used: 0, available: 0 },
        disk: { total: 15_000_000_000, used: 3_200_000_000, available: 11_800_000_000 },
        temperature_c: 47.3,
        services: [
          { node_id: null, memory_bytes: 96_000_000, cpu_percent: 1.2 },
          ...state.nodes
            .filter((n) => n.service === 'active')
            .map((n, i) => ({ node_id: n.id, memory_bytes: 38_000_000 + i * 4_000_000, cpu_percent: 0.8 + i / 10 })),
        ],
        nodes: state.nodes.map(({ id, name, engine_version, blocked }) => ({
          id,
          name,
          engine_version,
          lifecycle: 'ready',
          blocked,
        })),
      }),
    ),
  );
  await page.route('**/api/watchdog', (r) => r.fulfill(json({ enabled: state.watchdog, nodes: {} })));
  await page.route('**/api/version', (r) => r.fulfill(json({ version: '0.1.5', revision: null })));
  await page.route('**/api/panel/updates', (r) =>
    r.fulfill(
      json({
        enabled: true,
        current: '0.1.5',
        checked_at: ago(240),
        latest: { version: '0.1.6', date: '2026-11-28', notes: 'Обновлена справка панели.' },
        available: true,
        can_install: true,
        failed: false,
      }),
    ),
  );
  // The Yandex account page: signed in; a new sign-in shows the confirmation link and its QR code.
  const yandexBase = /\/api\/accounts\/\w+\/yandex/;
  await page.route(yandexBase, (r) => {
    const path = new URL(r.request().url()).pathname;
    const account = state.accounts.find((a) => path.includes(a.id));
    if (path.endsWith('/yandex'))
      return r.fulfill(
        json({
          id: account?.id,
          signed_in: !!account?.signed_in,
          user: account?.user,
          expected_login: '',
          busy: false,
          blocked: false,
          remote_logout: null,
          nodes: account?.nodes ?? [],
        }),
      );
    return r.fallback();
  });
  await page.route(/\/api\/accounts\/\w+\/yandex\/settings$/, (r) => r.fulfill(json({ ok: true })));
  await page.route(/\/api\/accounts\/\w+\/yandex\/login$/, (r) =>
    r.fulfill(json({ attempt_id: 'l'.repeat(32), state: 'waiting', expires_at: NOW.getTime() + 300_000 })),
  );
  await page.route(/\/api\/accounts\/\w+\/yandex\/login\/\w+$/, async (r) =>
    r.fulfill(
      json({
        state: 'waiting',
        expires_at: NOW.getTime() + 300_000,
        link: 'https://passport.yandex.ru/auth/demo',
        qr: await qr('https://passport.yandex.ru/auth/demo-for-the-user-guide'),
      }),
    ),
  );
  return unanswered;
}
