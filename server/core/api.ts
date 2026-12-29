import { parseNodeListQuery, selectNodeList } from '../../shared/node-list.js';
import { parseListQuery, selectAccounts, selectJobs } from '../../shared/panel-lists.js';
import type { AccountProvider, JobInput } from '../../shared/models.js';
import { adapters, ENGINE_VERSIONS } from './adapters.js';
import { csrfToken } from './auth.js';
import { PINNED_RELEASES, architecture } from './engine.js';
import { ApiError } from './errors.js';
import { publicJob, type JobDefinition } from './jobs.js';
import { log } from './log.js';
import type { MaxProfile } from './account-profiles.js';
import type { MailruCredentials } from './mailru-web.js';
import type { WebAction, WebProvider } from './web-login.js';
import { requireProfile } from './account-profiles.js';
import { cookiesText } from './yandex/session.js';
import { readNodeLog } from './node-log.js';
import { createBackup } from './backup.js';
import { panelVersion } from './version.js';
import type { Panel } from './panel.js';

type Query = Record<string, unknown>;
const ok = { ok: true } as const;

/**
 * Everything the HTTP process may ask of the panel. `public` methods run without a session;
 * every `owner` method receives the session owner first, after the worker has checked the token.
 */
export function createApi(panel: Panel) {
  const {
    registry,
    auth,
    jobs,
    engines,
    panelUpdates,
    setup,
    metrics,
    nodes,
    accounts,
    mailruDocuments,
    watchdog,
    runner,
  } = panel;
  /** Queues a job and wakes the runner; the job record is what the client sees. */
  const queued = (job: Parameters<typeof publicJob>[0]) => {
    runner.wake();
    return publicJob(job);
  };

  function enqueue(owner: string, key: string, input: JobInput) {
    switch (input.kind) {
      case 'system.prepare-l3':
        return queued(
          jobs.enqueue(owner, key, JSON.stringify(input), () => ({
            kind: input.kind,
            resource: 'system:l3',
            payload: {},
          })),
        );
      case 'cups.resource':
        return queued(accounts.cups.enqueue(owner, key, input.account_id, input.name));
      case 'mailru.resource':
        return queued(mailruDocuments.enqueue(owner, key, input.account_id, input.name));
      case 'yandex.upload':
      case 'yandex.refresh':
      case 'yandex.logout':
      case 'yandex.resource':
        return queued(accounts.yandex(input.account_id ?? 'yandex').enqueue(owner, key, input));
      case 'engine.experimental':
        return queued(panel.experimental.enqueue(owner, key, input.confirm));
      case 'node.rename':
      case 'engine.install': {
        const request = JSON.stringify(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)));
        return queued(
          jobs.enqueue(owner, key, request, (): JobDefinition => {
            if (input.kind === 'node.rename')
              return {
                kind: input.kind,
                resource: 'node:' + input.node_id,
                payload: { node_id: input.node_id, name: input.name.trim() },
              };
            return { kind: input.kind, resource: 'engine', payload: { version: input.version } };
          }),
        );
      }
      default:
        return queued(nodes.enqueue(owner, key, input));
    }
  }

  const publicMethods = {
    session(token: string | undefined) {
      const owner = auth.owner(token);
      return {
        logged_in: !!owner,
        password_set: auth.configured(),
        ...(owner && token ? { csrf: csrfToken(token) } : {}),
      };
    },
    /** A new login replaces the session it was made from, if any. */
    async login(password: string, ip: string, previousToken: string | undefined) {
      const token = await auth.login(password, ip);
      const previous = auth.owner(previousToken);
      if (previous) {
        accounts.cancelOwner(previous);
        auth.logout(previous);
      }
      return { token, csrf: csrfToken(token) };
    },
  };

  const ownerMethods = {
    // Panel
    logout: (owner: string) => {
      accounts.cancelOwner(owner);
      auth.logout(owner);
      return ok;
    },
    'change-password': async (owner: string, current: string, next: string, ip: string) => {
      await auth.changePassword(owner, current, next, ip);
      return ok;
    },
    backup: async (owner: string, password: string, ip: string) => {
      await auth.confirmPassword(owner, password, ip);
      if (accounts.changing()) throw new ApiError(409, 'jobs_running', 'Дождитесь завершения операции аккаунта');
      return createBackup(registry, panelVersion().revision ?? 'development', new Date(), owner);
    },
    version: () => panelVersion(),
    'panel-updates': () => panelUpdates.status(),
    'panel-update-settings': (_owner: string, enabled: boolean) => panelUpdates.configure(enabled),
    'panel-update-install': async (owner: string, password: string, ip: string, version: string) => {
      await auth.confirmPassword(owner, password, ip);
      if (!auth.validOwner(owner)) throw new ApiError(401, 'login_required', 'Нужно войти');
      if (jobs.pending('queued').length || jobs.pending('running').length)
        throw new ApiError(409, 'jobs_running', 'Дождитесь завершения заданий и повторите');
      return panelUpdates.install(version);
    },
    'panel-update-check': () => panelUpdates.checkNow(),
    metrics: () => metrics.snapshot(),
    setup: () => setup.status(),
    'experimental-check': () => panel.experimental.check(),
    engines: () => {
      const { installed, damaged } = engines.inventory();
      const damagedDev = damaged.some((e) => e.architecture === architecture() && e.version.startsWith('dev-'));
      const dev = installed
        .filter((e) => e.version.startsWith('dev-') && e.architecture === architecture())
        .map((e) => e.version);
      return {
        installed,
        damaged,
        experimental: damagedDev ? null : (panel.experimental.current(installed) ?? null),
        can_build: !damagedDev && panel.experimental.canBuild(),
        supported: [...dev, ...ENGINE_VERSIONS],
        sources: Object.fromEntries(ENGINE_VERSIONS.map((v) => [v, PINNED_RELEASES[v]!.repository])),
        architecture: architecture(),
      };
    },
    'watchdog-status': () => watchdog.status(),
    'watchdog-settings': (_owner: string, enabled: boolean) => watchdog.configure(enabled),

    // Jobs
    jobs: (owner: string, query: Query = {}) =>
      Object.keys(query).length
        ? selectJobs(
            jobs.list(owner, 'all'),
            parseListQuery('jobs', query),
            registry.listNodes(),
            registry.listAccounts(),
          )
        : { jobs: jobs.list(owner) },
    job: (owner: string, id: string) => publicJob(jobs.get(owner, id)),
    enqueue,

    // Nodes
    nodes: async (_owner: string, deleted = false) => ({ nodes: watchdog.annotate(await nodes.list(deleted)) }),
    'nodes-table': async (_owner: string, query: Query) =>
      selectNodeList(watchdog.annotate(await nodes.list('all')), parseNodeListQuery(query)),
    node: (_owner: string, id: string) => nodes.detail(id),
    'node-events': (_owner: string, id: string, query: Query) => nodes.events(id, query),
    'node-share': (_owner: string, id: string) => nodes.share(id),
    'node-reconcile': async (_owner: string, id: string) =>
      (await watchdog.recover(id)) ? ok : nodes.recoverBlocked(id),
    'node-log': async (_owner: string, id: string) => {
      if (!registry.listNodes().some((n) => n.id === id)) throw new ApiError(404, 'not_found', 'Нода не найдена');
      try {
        return { entries: await readNodeLog(id) };
      } catch (error) {
        log.warn({ err: error, node: id }, 'node service log unavailable');
        throw new ApiError(503, 'log_unavailable', 'Журнал службы недоступен');
      }
    },
    adapters: () => ({
      adapters: adapters.map((a) => ({
        ...a,
        versions: [...ENGINE_VERSIONS],
        automatic_resource: ['telemost', 'boards', 'vyandex', 'mailru', 'cupsonline'].includes(a.type),
        profile: a.type === 'oneme' ? 'max-fields' : 'link',
      })),
    }),

    // Accounts
    accounts: (_owner: string, query: Query = {}) => {
      const unreadable = new Set<string>();
      const rows = accounts.list(unreadable);
      const result = Object.keys(query).length
        ? selectAccounts(rows, parseListQuery('accounts', query))
        : { accounts: rows };
      return unreadable.size ? { ...result, unreadable_nodes: [...unreadable] } : result;
    },
    'account-create': (_owner: string, input: { provider: AccountProvider; name: string }) =>
      accounts.create(input.provider, input.name),
    'account-rename': (_owner: string, id: string, name: string) => {
      requireProfile(registry, id);
      if (!name.trim()) throw new ApiError(400, 'invalid_name', 'Укажите название аккаунта');
      registry.renameAccount(id, name);
      return ok;
    },
    'account-logout': (_owner: string, id: string, localOnly = false) => accounts.logout(id, localOnly),
    'account-delete': (_owner: string, id: string) => accounts.remove(id),
    'account-mailru': (_owner: string, id: string, cookies: string) => accounts.setMailru(id, cookies),
    'account-max': (_owner: string, id: string, profile: MaxProfile) => accounts.setMax(id, profile),
    'max-login-start': (owner: string, id: string, phone: string) => accounts.startMaxLogin(owner, id, phone),
    'max-login-confirm': (owner: string, id: string, attempt: string, code: string) =>
      accounts.confirmMaxLogin(owner, id, attempt, code),
    'max-web-start': (owner: string, id: string, phone: string) => accounts.startMaxWeb(owner, id, phone),
    'mailru-web-start': (owner: string, id: string, credentials?: MailruCredentials) =>
      accounts.startMailruWeb(owner, id, credentials),
    'web-frame': (owner: string, provider: WebProvider, id: string, attempt: string) =>
      accounts.frameWeb(owner, provider, id, attempt),
    'web-input': (owner: string, provider: WebProvider, id: string, attempt: string, action: WebAction) =>
      accounts.inputWeb(owner, provider, id, attempt, action),
    'web-cancel': (owner: string, provider: WebProvider, id: string, attempt: string) =>
      accounts.cancelWeb(owner, provider, id, attempt),
    'mailru-result': (owner: string, id: string, job: string) => mailruDocuments.result(owner, id, job),
    'cups-login': (_owner: string, id: string, email: string, password: string) =>
      accounts.cups.login(id, email, password),
    'cups-result': (owner: string, id: string, job: string) => accounts.cups.result(owner, id, job),

    // Yandex accounts: the account ID comes first
    'yandex-status': (_owner: string, account: string) => accounts.yandex(account).status(),
    'yandex-recover': (_owner: string, account: string) => accounts.yandex(account).recoverBlocked(),
    'yandex-settings': (_owner: string, account: string, expectedLogin: string) =>
      accounts.yandex(account).settings(expectedLogin),
    'yandex-login-start': (owner: string, account: string) => {
      const yandex = accounts.yandex(account);
      yandex.assertAvailable();
      return accounts.login(yandex.id).start(owner);
    },
    'yandex-login-status': (owner: string, account: string, attempt: string) =>
      accounts.login(accounts.yandex(account).id).status(owner, attempt),
    'yandex-login-cancel': (owner: string, account: string, attempt: string) =>
      accounts.login(accounts.yandex(account).id).cancel(owner, attempt),
    'yandex-login-accept': (owner: string, account: string, attempt: string) => {
      const yandex = accounts.yandex(account);
      return accounts
        .login(yandex.id)
        .accept(owner, attempt, (session, user) =>
          queued(
            yandex.enqueue(
              owner,
              'login-' + attempt,
              { kind: 'yandex.upload', cookies: cookiesText(session.jar) },
              user,
            ),
          ),
        );
    },
    'yandex-result': (owner: string, account: string, job: string) => accounts.yandex(account).result(owner, job),
    'yandex-acknowledge': (owner: string, account: string, job: string) =>
      accounts.yandex(account).acknowledge(owner, job),
  };

  return { public: publicMethods, owner: ownerMethods };
}

export type PanelApi = ReturnType<typeof createApi>;
export type PublicMethod = keyof PanelApi['public'];
export type OwnerMethod = keyof PanelApi['owner'];
/** Arguments of an owner method as the HTTP process passes them: without the owner. */
export type OwnerArgs<M extends OwnerMethod> = PanelApi['owner'][M] extends (owner: string, ...args: infer A) => unknown
  ? A
  : [];
export type MethodResult<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;
