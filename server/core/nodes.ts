import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { JobInput, ManagedNode, NodeSettings, MaxCredentials } from '../../shared/models.js';
import { parseListQuery, selectNodeEvents } from '../../shared/panel-lists.js';
import { Registry } from './registry.js';
import { Engines } from './engine.js';
import { mailruConfigured, requireProfile, resolveMaxPair } from './account-profiles.js';
import {
  ENGINE_VERSIONS,
  engineResource,
  settings,
  validateCookies,
  maxCredentials,
  resourceHash,
  maxTokenHash,
} from './adapters.js';
import { Jobs, publicJob, type JobSummary, type StoredJob } from './jobs.js';
import { identifier, privateRead, sha } from './node-files.js';
import {
  ListedServiceStates,
  nodeServices,
  runWithInput,
  type CoreStatus,
  type NodeServices,
} from './node-services.js';
import { qrDataUrl } from './qr.js';
import { all } from './sql.js';
import { failure, NodeStore, type Operation, type Row } from './node-store.js';
import { NodeRunner } from './node-runner.js';
import { errorKind, log } from './log.js';
import { obj, parseOutside, parseOwn, str } from './json.js';
export type NodeInput =
  Extract<JobInput, { kind: `node.${string}` }> extends infer T ? Exclude<T, { kind: 'node.rename' }> : never;
/** What a node job will do, worked out and checked before anything is written. */
interface Plan {
  /** The job creates a node (create, duplicate). */
  create: boolean;
  name?: string;
  start?: boolean;
  /** The node before the job; for a duplicate, the node it is copied from. */
  source?: Row;
  /** Settings of the revision the job publishes, if it publishes one. */
  config?: NodeSettings;
  cookies?: string;
  max?: MaxCredentials;
  /** Accounts the job uses; they must not be busy with their own jobs. */
  accounts: Set<string>;
  /** Engine the node runs on during the job. */
  version: string;
  /** Engine the node switches to (node.engine, node.engine-rollback). */
  targetEngine?: string;
}
/** Jobs that start the engine: it must be installed, verified and supported by the adapters. */
const STARTS_ENGINE = new Set<NodeInput['kind']>([
  'node.create',
  'node.duplicate',
  'node.configure',
  'node.start',
  'node.restart',
  'node.restore',
]);
/** Jobs on an existing node that need its account to be usable. */
const USES_ACCOUNT = new Set<NodeInput['kind']>(['node.start', 'node.restart', 'node.engine', 'node.engine-rollback']);
/** Accounts that node settings use: Yandex, Mail.ru or CUPS, and both MAX profiles. */
function accountsOf(...configs: NodeSettings[]) {
  const ids = new Set<string>();
  for (const config of configs) {
    if (config.account_id) ids.add(config.account_id);
    if (config.max_accounts) ids.add(config.max_accounts.server).add(config.max_accounts.client);
  }
  return ids;
}
function name(value: string) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > 120 || /[\x00-\x1f\x7f]/.test(value))
    throw failure('invalid_name', 'Укажите имя ноды', 400);
  return value.trim();
}
export class Nodes {
  private readonly store: NodeStore;
  private readonly runner: NodeRunner;
  private readonly listedStates: ListedServiceStates;
  /** Set by the panel: waits until L3 is ready. */
  requireL3?: () => Promise<void>;
  /** Set by the accounts: fails unless the Yandex account has a usable session. */
  maxLogoutPending?: (id: string) => boolean;
  requireYandexSession?: (id: string) => void;
  private readonly registry: Registry;
  constructor(
    registry: Registry,
    private engines: Engines,
    private jobs: Jobs,
    private services: NodeServices = nodeServices,
    startTimeout = 45000,
    /** Versions nodes may run on, oldest first; tests pass more than the panel offers. */
    private versions: readonly string[] = ENGINE_VERSIONS,
  ) {
    this.registry = registry;
    this.listedStates = new ListedServiceStates(services);
    this.store = new NodeStore(registry);
    try {
      jobs.cleanupOperations();
    } catch (error) {
      log.warn({ cause: errorKind(error) }, 'Unable to clean stale operation files');
    }
    this.runner = new NodeRunner(
      this.store,
      engines,
      jobs,
      services,
      this.listedStates,
      async () => this.requireL3?.(),
      startTimeout,
    );
  }
  purgeExperimental(ids: string[], version: string) {
    return this.runner.purgeExperimental(ids, version);
  }
  handlers() {
    return this.runner.handlers();
  }
  execute(job: StoredJob) {
    return this.runner.execute(job);
  }
  recoverBlocked(id: string) {
    return this.runner.recoverBlocked(id);
  }
  /** Stops a node while its account is changed. */
  accountStop(id: string) {
    return this.runner.accountStop(id);
  }
  restartInPlace(id: string) {
    return this.runner.restartInPlace(id);
  }
  accountStart(id: string, enabled = true) {
    return this.runner.accountStart(id, enabled);
  }
  /**
   * Queues a node job. Everything that can be checked is checked before the job exists: the plan
   * is worked out outside SQLite (file reads, engine checks), then the node rows, resource claims
   * and the operation file are written in the job's transaction.
   */
  enqueue(owner: string, key: string, input: NodeInput): StoredJob {
    const request = JSON.stringify(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)));
    const previousJob = this.jobs.replay(owner, key, request);
    if (previousJob) return previousJob;
    const busyAccounts = this.busyAccounts();
    if (busyAccounts.length && 'node_id' in input) {
      const existing = this.store.row(input.node_id);
      if (existing.revision) this.assertAccountsIdle(accountsOf(this.store.readSettings(existing)), busyAccounts);
    }
    if (input.kind === 'node.purge') return this.enqueuePurge(owner, key, request, input);
    if ('node_id' in input && this.runner.isReconciling(input.node_id))
      throw failure('resource_busy', 'Выполняется восстановление управления нодой');
    const plan =
      input.kind === 'node.create'
        ? this.planCreate(input)
        : input.kind === 'node.duplicate'
          ? this.planDuplicate(input)
          : this.planExisting(input);
    if (plan.config) this.assertAccountsIdle(plan.accounts, busyAccounts);
    if (STARTS_ENGINE.has(input.kind)) this.requireSupportedEngine(plan.version);
    return this.record(owner, key, request, input.kind, plan);
  }
  private enqueuePurge(owner: string, key: string, request: string, input: Extract<NodeInput, { confirm: string }>) {
    const row = this.store.row(input.node_id);
    if (row.lifecycle !== 'deleted')
      throw failure('not_deleted', 'Окончательно удалить можно только ранее удалённую ноду');
    if (input.confirm !== input.node_id)
      throw failure('confirmation_required', 'Подтвердите окончательное удаление выбранной ноды', 400);
    return this.jobs.enqueue(owner, key, request, () => ({
      kind: input.kind,
      resource: 'node:' + input.node_id,
      payload: { node_id: input.node_id },
    }));
  }
  private planCreate(input: Extract<NodeInput, { kind: 'node.create' }>): Plan {
    const max = this.maxForTransport(input.transport, input);
    const config = settings(input.transport, input.url, input.mode, max?.server_uid);
    this.bindAccount(config, input.account_id, input.cookies);
    const cookies = this.cookiesFor(config, input.cookies);
    if (input.max_accounts) config.max_accounts = input.max_accounts;
    return {
      create: true,
      name: name(input.name),
      start: input.start,
      config,
      cookies,
      max,
      accounts: accountsOf(config),
      version: input.version ? this.installedEngine(input.version) : this.newestEngine(),
    };
  }
  /** A new node with the transport, mode and engine of an existing one; the link and account may change. */
  private planDuplicate(input: Extract<NodeInput, { kind: 'node.duplicate' }>): Plan {
    const source = this.store.row(input.source_id);
    if (source.lifecycle === 'deleted') throw failure('deleted', 'Сначала восстановите исходную ноду');
    const old = this.store.readSettings(source);
    const max = this.maxForTransport(old.transport, input);
    const config = settings(old.transport, input.url, old.mode, max?.server_uid);
    this.bindAccount(config, input.account_id === undefined ? old.account_id : input.account_id, input.cookies);
    const nodeName = name(input.name);
    const cookies = this.cookiesFor(config, input.cookies, source);
    if (input.max_accounts) config.max_accounts = input.max_accounts;
    return {
      create: true,
      name: nodeName,
      start: input.start,
      source,
      config,
      cookies,
      max,
      accounts: accountsOf(config),
      version: source.engine_version,
    };
  }
  private planExisting(input: Exclude<NodeInput, { kind: 'node.create' | 'node.duplicate' }>): Plan {
    const source = this.store.row(input.node_id);
    if (input.kind === 'node.restore') {
      if (source.lifecycle !== 'deleted') throw failure('not_deleted', 'Нода не удалена');
      this.store.clean(source);
    } else if (source.lifecycle === 'deleted') throw failure('deleted', 'Сначала восстановите ноду');
    if (USES_ACCOUNT.has(input.kind)) {
      const current = this.store.readSettings(source);
      this.bindAccount(current, current.account_id);
    }
    if (input.kind === 'node.delete' && input.confirm !== input.node_id)
      throw failure('confirmation_required', 'Подтвердите удаление выбранной ноды', 400);
    const plan: Plan = { create: false, source, accounts: new Set(), version: source.engine_version };
    if (input.kind === 'node.engine' || input.kind === 'node.engine-rollback')
      plan.targetEngine = this.planEngine(source, input);
    if (input.kind === 'node.configure') Object.assign(plan, this.planConfigure(source, input));
    return plan;
  }
  /** The engine version a node switches to: the requested one or, for a rollback, the previous one. */
  private planEngine(source: Row, input: Extract<NodeInput, { kind: 'node.engine' | 'node.engine-rollback' }>) {
    this.store.clean(source);
    const target = input.kind === 'node.engine' ? input.version : this.store.previousEngine(source.node_id);
    if (!target) throw failure('no_previous_engine', 'Нет предыдущей версии этой ноды');
    if (input.kind === 'node.engine' && !this.versions.includes(target) && !/^dev-[a-f0-9]{12}$/.test(target))
      throw this.unsupportedEngine();
    if (target === source.engine_version) throw failure('same_engine', 'Нода уже использует эту версию');
    this.engines.verify(target);
    return target;
  }
  /** New settings of a node; what the request leaves out (account, MAX profiles, cookies) is kept. */
  private planConfigure(
    source: Row,
    input: Extract<NodeInput, { kind: 'node.configure' }>,
  ): Pick<Plan, 'config' | 'cookies' | 'max' | 'accounts'> {
    const old = this.store.readSettings(source);
    const max = this.maxForTransport(old.transport, input, old, source);
    const config = settings(old.transport, input.url, input.mode, max?.server_uid);
    const pair = input.max_accounts ?? (input.max ? undefined : old.max_accounts);
    if (pair) config.max_accounts = pair;
    this.bindAccount(config, input.account_id === undefined ? old.account_id : input.account_id, input.cookies);
    const cookies = this.cookiesFor(config, input.cookies, source);
    return { config, cookies, max, accounts: accountsOf(old, config) };
  }
  /** MAX credentials for a MAX node; other transports must not receive any. */
  private maxForTransport(
    transport: NodeSettings['transport'],
    input: { max?: Partial<MaxCredentials>; max_accounts?: NodeSettings['max_accounts'] },
    old?: NodeSettings,
    row?: Row,
  ) {
    if (transport === 'oneme') return this.maxFor(input, old, row);
    if (input.max || input.max_accounts)
      throw failure('unexpected_max', 'Токены MAX не используются этим транспортом', 400);
    return undefined;
  }
  /**
   * Cookies of a Yandex node without an account: the given ones or, when none are given,
   * those of `from`. Other nodes must not receive cookies.
   */
  private cookiesFor(config: NodeSettings, cookies: string | undefined, from?: Row) {
    if (config.transport !== 'vyandex' || config.account_id) {
      if (cookies) throw failure('unexpected_cookies', 'Для этого транспорта cookies не требуются', 400);
      return undefined;
    }
    if (from && cookies === undefined) {
      const existing = this.store.revisionPath(from, 'yandex-cookies.txt');
      if (existsSync(existing)) return privateRead(existing).toString();
    }
    return validateCookies(cookies ?? '');
  }
  /** A supported version that is installed on this board. */
  private installedEngine(version: string) {
    this.requireSupportedEngine(version);
    this.engines.verify(version);
    return version;
  }
  /** The engine of a new node when the request names none: the newest supported version installed. */
  private newestEngine() {
    for (const version of [...this.versions].reverse())
      try {
        this.engines.verify(version);
        return version;
      } catch {
        // Not installed, or the package is damaged: try an older one.
      }
    throw failure('engine_missing', 'Установите OpenFlux на странице «Устройство»');
  }
  private unsupportedEngine() {
    return failure('unsupported_engine', 'Адаптеры проверены с OpenFlux ' + this.versions.join(', '));
  }
  private requireSupportedEngine(version: string) {
    if (!this.versions.includes(version) && !/^dev-[a-f0-9]{12}$/.test(version)) throw this.unsupportedEngine();
    this.engines.verify(version);
  }
  /** Accounts with a job holding their lock: nodes that use them must wait. */
  private busyAccounts() {
    return this.registry.transaction((db) =>
      all<{ resource: string }>(db, "SELECT resource FROM jobs WHERE resource LIKE 'account:%' AND holds_lock=1"),
    );
  }
  /** Writes the node rows, resource claims and the operation file in the job's transaction. */
  private record(owner: string, key: string, request: string, kind: NodeInput['kind'], plan: Plan): StoredJob {
    const engineHistory = plan.targetEngine ? this.store.previousEngine(plan.source!.node_id) : undefined;
    const opId = identifier();
    try {
      return this.jobs.enqueue(owner, key, request, (db) => {
        const id = plan.create ? identifier() : plan.source!.node_id;
        const previous = plan.create ? this.insertNode(db, id, plan) : plan.source!;
        this.claimResources(db, id, kind, plan);
        const op: Operation = {
          id: opId,
          node_id: id,
          kind,
          phase: 'queued',
          previous,
          ...(plan.targetEngine ? { targetEngine: plan.targetEngine, previousEngineHistory: engineHistory } : {}),
        };
        if (plan.config) {
          op.settings = plan.config;
          op.revision = identifier();
          op.cookies = plan.cookies;
          op.max = plan.max;
          op.key = plan.create ? randomBytes(32).toString('base64url') : this.store.channelKey(plan.source!);
        }
        if (plan.create) op.start = plan.start;
        this.store.saveOperation(op);
        return {
          kind,
          resource: 'node:' + id,
          payload: {
            node_id: id,
            operation_id: opId,
            ...(plan.config ? { account_ids: JSON.stringify([...plan.accounts]) } : {}),
          },
        };
      });
    } catch (error) {
      rmSync(this.store.opPath(opId), { force: true });
      throw error;
    }
  }
  /** Rows of a new node, in the state `preparing` until its first revision is published. */
  private insertNode(db: DatabaseSync, id: string, plan: Plan): Row {
    const config = plan.config!;
    db.prepare('INSERT INTO nodes(id,name,transport) VALUES (?,?,?)').run(id, plan.name!, config.transport);
    const row: Row = {
      node_id: id,
      engine_version: plan.version,
      mode: config.mode,
      lifecycle: 'preparing',
      revision: null,
      resource_hash: resourceHash(config),
      last_error: null,
    };
    this.store.claim(db, row.resource_hash, id);
    db.prepare('INSERT INTO managed_nodes VALUES (?,?,?,?,?,?,?)').run(
      id,
      row.engine_version,
      row.mode,
      row.lifecycle,
      row.revision,
      row.resource_hash,
      row.last_error,
    );
    return row;
  }
  /** One link or server account serves one node: claims fail when another node holds them. */
  private claimResources(db: DatabaseSync, id: string, kind: NodeInput['kind'], plan: Plan) {
    if (!plan.create && plan.config) this.store.claim(db, resourceHash(plan.config), id);
    else if (kind === 'node.restore') {
      const source = plan.source!;
      this.store.claim(db, source.resource_hash, id);
      if (this.store.readSettings(source).transport === 'oneme')
        this.store.claim(db, maxTokenHash(this.store.readMax(source)), id);
    }
    if (plan.max) this.store.claim(db, maxTokenHash(plan.max), id);
  }
  events(id: string, raw: Record<string, unknown> = {}) {
    this.store.row(id);
    const paginated = Object.keys(raw).length > 0;
    const params = ['node:' + id];
    let sql = 'SELECT id,kind,state,progress,created_at,updated_at,resource FROM jobs WHERE resource=?';
    if (typeof raw.state === 'string' && raw.state) {
      sql += ' AND state=?';
      params.push(raw.state);
    }
    if (!paginated) sql += ' ORDER BY created_at DESC,rowid DESC LIMIT 50';
    const events = this.registry.transaction((db) => all<JobSummary>(db, sql, ...params).map(publicJob));
    return paginated ? selectNodeEvents(events, parseListQuery('journal', raw)) : { events };
  }
  private bindAccount(config: NodeSettings, id?: string | null, cookies?: string) {
    if (config.transport === 'cupsonline') {
      if (!id) throw failure('cups_account_required', 'Выберите аккаунт Cups.online', 400);
      requireProfile(this.registry, id, 'cups');
      config.account_id = id;
      return;
    }
    if (config.transport === 'mailru') {
      if (!id) throw failure('mailru_account_required', 'Выберите аккаунт Mail.ru', 400);
      requireProfile(this.registry, id, 'mailru');
      if (!mailruConfigured(this.registry, id))
        throw failure('mailru_cookies_required', 'Войдите в выбранный аккаунт Mail.ru');
      config.account_id = id;
      return;
    }
    if (!id) return;
    if (config.transport === 'oneme') throw failure('unexpected_account', 'MAX не использует аккаунт Яндекса', 400);
    if (cookies) throw failure('unexpected_cookies', 'Используются cookies выбранного аккаунта', 400);
    this.requireYandex(id);
    config.account_id = id;
  }
  private requireYandex(id: string) {
    requireProfile(this.registry, id, 'yandex');
    if (!this.requireYandexSession) throw failure('yandex_login_required', 'Сессия Яндекса недоступна');
    this.requireYandexSession(id);
  }
  private maxFor(
    input: { max?: Partial<MaxCredentials>; max_accounts?: NodeSettings['max_accounts'] },
    old?: NodeSettings,
    row?: Row,
  ) {
    if (input.max && input.max_accounts)
      throw failure('conflicting_max', 'Выберите профили MAX или введите токены вручную', 400);
    const pair = input.max_accounts ?? (!input.max ? old?.max_accounts : undefined);
    if (pair) return resolveMaxPair(this.registry, pair);
    return maxCredentials(input.max, row ? this.store.readMax(row) : undefined);
  }
  private assertAccountsIdle(ids: Set<string>, busy: { resource: string }[]) {
    if (
      [...ids].some((id) => this.maxLogoutPending?.(id)) ||
      busy.some((job) => ids.has(job.resource.slice('account:'.length)))
    )
      throw failure('account_busy', 'Дождитесь операции аккаунта');
  }
  hasPendingAccountJob(accountId: string) {
    const jobs = this.registry.transaction((db) =>
      all<{ resource: string; payload: string }>(
        db,
        "SELECT resource,payload FROM jobs WHERE resource LIKE 'node:%' AND holds_lock=1",
      ),
    );
    if (!jobs.length) return false;
    const linked = new Set(this.linkedAccounts(accountId).map((n) => 'node:' + n.id));
    return jobs.some((job) => {
      const payload = parseOwn<{ account_ids?: string; operation_id?: string }>(job.payload);
      if (linked.has(job.resource)) return true;
      if (payload.account_ids) return parseOwn<string[]>(payload.account_ids).includes(accountId);
      // Queued operations from older installations can reference an unpublished revision.
      if (payload.operation_id) {
        const op = this.store.readOperation(payload.operation_id);
        return (
          op.settings?.account_id === accountId ||
          (accountId === 'yandex' && op.kind === 'node.configure' && !!op.previous.revision)
        );
      }
      return false;
    });
  }
  // Readers can isolate damaged revisions. Mutations require complete proof of all links.
  accountLinks(unreadable?: Set<string>) {
    const rows = this.registry.transaction((db) =>
      all<Row>(db, 'SELECT * FROM managed_nodes WHERE revision IS NOT NULL'),
    );
    const links = new Map<string, { id: string; transport: string; url: string; deleted: boolean }[]>();
    for (const row of rows) {
      try {
        // Read the committed revision even if a queued reconfiguration has already switched current.
        const revision = row.revision!;
        if (!/^[a-f0-9]{32}$/.test(revision)) throw failure('external_edit', 'Некорректная ревизия ноды');
        const dir = join(this.store.directory(row.node_id), 'revisions', revision);
        const raw = privateRead(join(dir, 'settings.json'));
        const manifest = parseOwn<Record<string, string>>(privateRead(join(dir, 'manifest.json')).toString());
        if (sha(raw) !== manifest['settings.json'])
          throw failure('external_edit', 'Настройки ноды изменены вне панели');
        const settings = JSON.parse(raw.toString()) as NodeSettings;
        const ids = [settings.account_id, settings.max_accounts?.server, settings.max_accounts?.client];
        for (const id of new Set(ids)) {
          if (!id) continue;
          const linked = links.get(id) ?? [];
          linked.push({
            id: row.node_id,
            transport: settings.transport,
            url: settings.url,
            deleted: row.lifecycle === 'deleted',
          });
          links.set(id, linked);
        }
      } catch {
        if (!unreadable) throw failure('external_edit', 'Не удалось проверить настройки ноды ' + row.node_id);
        unreadable.add(row.node_id);
      }
    }
    return links;
  }
  linkedAccounts(accountId: string, unreadable?: Set<string>) {
    return this.accountLinks(unreadable).get(accountId) ?? [];
  }
  async list(deleted: boolean | 'all' = false): Promise<ManagedNode[]> {
    const blocked = new Set(
      this.registry
        .transaction((db) =>
          all<{ resource: string }>(db, "SELECT resource FROM jobs WHERE state='interrupted' AND holds_lock=1"),
        )
        .map((job) => job.resource),
    );
    const managed = this.registry.transaction((db) => all<Row>(db, 'SELECT * FROM managed_nodes'));
    const index = new Map(managed.map((row) => [row.node_id, row]));
    const ids = managed
      .filter((row) => deleted === 'all' || (row.lifecycle === 'deleted') === deleted)
      .map((row) => row.node_id);
    let states: Awaited<ReturnType<NodeServices['states']>> = {};
    try {
      states = await this.listedStates.read(ids);
    } catch (error) {
      // Report the state as unavailable, never invent "stopped".
      log.debug({ cause: errorKind(error) }, 'node service states unavailable');
    }
    return this.registry.listNodes().flatMap<ManagedNode>((node) => {
      const row = index.get(node.id);
      if (!row || (deleted !== 'all' && (row.lifecycle === 'deleted') !== deleted)) return [];
      return [
        {
          ...node,
          blocked: blocked.has('node:' + node.id),
          engine_version: row.engine_version,
          previous_engine: this.store.previousEngine(node.id),
          mode: row.mode,
          lifecycle: row.lifecycle,
          last_error: row.last_error,
          service: states[node.id]?.active ?? 'unknown',
          enabled: states[node.id]?.enabled ?? false,
        },
      ];
    });
  }
  async detail(id: string) {
    const row = this.store.row(id);
    const value = this.store.readSettings(row);
    let health: CoreStatus | undefined;
    try {
      health = await this.services.health(id);
    } catch {
      /* core may be stopped */
    }
    return {
      settings: value,
      health,
      cookies_present: !!value.account_id || existsSync(this.store.revisionPath(row, 'yandex-cookies.txt')),
    };
  }
  async share(id: string) {
    const row = this.store.row(id);
    if (row.lifecycle === 'deleted') throw failure('deleted', 'Сначала восстановите ноду');
    const config = this.store.readSettings(row);
    this.engines.verify(row.engine_version);
    const title = this.registry.listNodes().find((n) => n.id === id)!.name;
    const key = this.store.channelKey(row);
    if (config.transport === 'oneme') {
      const max = this.store.readMax(row);
      return {
        kind: 'max' as const,
        uid: max.server_uid,
        uid_qr: await qrDataUrl(max.server_uid),
        client_token: max.client_token,
        key,
        token_qr: await qrDataUrl(max.client_token).catch(() => null),
        key_qr: await qrDataUrl(key),
      };
    }
    const result = obj(
      parseOutside(
        await runWithInput(
          this.store.enginePath(row.engine_version),
          ['--make-link', '-'],
          JSON.stringify({
            name: title,
            negotiate: true,
            secret: key,
            context: config.url,
            transports: [{ type: config.transport, url: engineResource(config) }],
          }),
        ),
      ),
    );
    const link = str(result.link);
    if (!link?.startsWith('openflux://v1/')) throw Error('Invalid profile');
    return { link, qr: await qrDataUrl(link) };
  }
}
