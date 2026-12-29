import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { LEGACY_YANDEX_ACCOUNT_ID, Registry, rejectSymlinks } from '../registry.js';
import { atomicWrite, identifier, privateRead } from '../node-files.js';
import { ApiError } from '../errors.js';
import { Jobs, JobFailure, resourceLocked, type StoredJob, type JobHandler } from '../jobs.js';
import { Nodes } from '../nodes.js';
import { nodeServices, type NodeServices } from '../node-services.js';
import { Session, identity, cookiesText, parseCookies, revokeCurrent, type Identity } from './session.js';
import { Resources, type Resource, type YandexTransport } from './resources.js';
import type { YandexJobInput } from '../../../shared/models.js';
import type { YandexAccountStatus, YandexJobResult } from '../../../shared/yandex.js';
import { one } from '../sql.js';
import { parseOwn } from '../json.js';

interface Operation {
  id: string;
  kind: YandexJobInput['kind'];
  phase: 'queued' | 'working' | 'complete' | 'reverted';
  cookies?: string;
  user?: Identity;
  previous?: { cookies?: string; user?: Identity };
  active?: string[];
  enabled?: Record<string, boolean>;
  transport?: YandexTransport;
  name?: string;
  known?: Partial<Resource>;
  step?: string;
  error?: string;
  remote_logout?: 'pending' | 'revoked' | 'unconfirmed';
}
export class YandexAccount {
  readonly directory: string;
  private operations: string;
  private recovering = false;
  constructor(
    private registry: Registry,
    private nodes: Nodes,
    private jobs: Jobs,
    private services: NodeServices = nodeServices,
    private factory = (text?: string) => new Session(text ? parseCookies(text) : undefined),
    private revoke = revokeCurrent,
    readonly id: string = LEGACY_YANDEX_ACCOUNT_ID,
  ) {
    this.directory = registry.layout.accountDirectory(this.id);
    this.operations = join(this.directory, 'operations');
    rejectSymlinks(this.operations);
    mkdirSync(this.operations, { recursive: true, mode: 0o700 });
  }
  get resource() {
    return 'account:' + this.id;
  }
  private file(name: string) {
    return join(this.directory, name);
  }
  private read<T>(name: string): T | undefined {
    const path = this.file(name);
    return existsSync(path) ? parseOwn<T>(privateRead(path).toString()) : undefined;
  }
  private opPath(id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw Error('Invalid operation');
    return join(this.operations, id + '.json');
  }
  private save(op: Operation) {
    atomicWrite(this.opPath(op.id), JSON.stringify(op));
  }
  private load(job: StoredJob): Operation {
    const ref = parseOwn<{ operation_id: string }>(job.payload);
    const op = parseOwn<Operation>(privateRead(this.opPath(ref.operation_id)).toString());
    if (op.kind !== job.kind) throw Error('Operation mismatch');
    return op;
  }
  busy() {
    return this.recovering || this.registry.transaction((db) => resourceLocked(db, this.resource));
  }
  assertAvailable() {
    if (this.busy())
      throw new ApiError(409, 'account_busy', 'Дождитесь операции аккаунта или проверьте прерванное задание');
  }
  private assertNodesIdle() {
    if (this.nodes.hasPendingAccountJob(this.id))
      throw new ApiError(409, 'nodes_busy', 'Дождитесь заданий нод или восстановите управление');
  }
  require() {
    const user = this.read<Identity>('identity.json');
    if (!user || !existsSync(this.file('cookies.txt')))
      throw new ApiError(409, 'yandex_login_required', 'Сначала войдите в общий аккаунт Яндекса');
    const s = this.session();
    try {
      if (!s.jar.getCookiesSync('https://yandex.ru/').some((c) => c.key === 'Session_id')) throw Error();
    } catch {
      throw new ApiError(409, 'yandex_login_required', 'Вход в Яндекс устарел');
    } finally {
      s.clear();
    }
    return user;
  }
  private session() {
    return this.factory(privateRead(this.file('cookies.txt'), 48000).toString());
  }
  verifyExpected(user: Identity) {
    const expected = this.read<{ expected_login: string }>('settings.json')?.expected_login;
    const normalize = (s: string) => s.toLowerCase().replace(/@yandex\.ru$/, '');
    if (expected && normalize(user.login) !== normalize(expected))
      throw new ApiError(
        409,
        'wrong_yandex_account',
        'Вошёл другой аккаунт Яндекса. Вход не сохранён; проверьте устройства и сессии в Яндекс ID.',
      );
    const current = this.read<Identity>('identity.json');
    if (current && current.uid !== user.uid && this.nodes.linkedAccounts(this.id).length)
      throw new ApiError(
        409,
        'account_in_use',
        'К нодам привязан другой аккаунт. Сначала отвяжите ноды или используйте прежний аккаунт.',
      );
  }
  settings(expected: string) {
    this.assertAvailable();
    if (typeof expected !== 'string' || expected.length > 254 || !/^[-A-Za-z0-9_.@]*$/.test(expected))
      throw new ApiError(400, 'invalid_login', 'Некорректный ожидаемый логин');
    atomicWrite(this.file('settings.json'), JSON.stringify({ expected_login: expected }));
    return this.status();
  }
  status(nodeIds = this.nodes.linkedAccounts(this.id, new Set()).map((n) => n.id)): YandexAccountStatus {
    const user = this.read<Identity & { checked_at?: number }>('identity.json');
    let signed = false;
    try {
      this.require();
      signed = true;
    } catch {
      /* absent or expired */
    }
    const blocked = this.registry.transaction(
      (db) =>
        db
          .prepare("SELECT id FROM jobs WHERE resource=? AND holds_lock=1 AND state='interrupted'")
          .get(this.resource) as { id: string } | undefined,
    );
    return {
      id: this.id,
      signed_in: signed,
      user,
      expected_login: this.read<{ expected_login: string }>('settings.json')?.expected_login ?? '',
      busy: this.busy(),
      blocked: !!blocked,
      remote_logout: this.read<{ state: string }>('logout.json')?.state ?? null,
      nodes: nodeIds,
    };
  }
  enqueue(owner: string, key: string, input: YandexJobInput, verified?: Identity): StoredJob {
    if (input.account_id !== undefined && input.account_id !== this.id)
      throw new ApiError(400, 'wrong_account', 'Выбран другой аккаунт');
    const scopedInput = this.id === LEGACY_YANDEX_ACCOUNT_ID ? input : { ...input, account_id: this.id };
    const request = JSON.stringify(Object.entries(scopedInput).sort(([a], [b]) => a.localeCompare(b)));
    const previous = this.jobs.replay(owner, key, request);
    if (previous) return previous;
    this.assertAvailable();
    this.assertNodesIdle();
    const op: Operation = { id: identifier(), kind: input.kind, phase: 'queued' };
    if (input.kind === 'yandex.upload') {
      const jar = parseCookies(input.cookies);
      try {
        op.cookies = cookiesText(jar);
      } finally {
        jar.removeAllCookiesSync();
      }
      op.user = verified;
    }
    if (input.kind === 'yandex.resource') {
      this.require();
      if (!['telemost', 'boards', 'vyandex'].includes(input.transport))
        throw new ApiError(400, 'unsupported_transport', 'Ресурс недоступен');
      if (!input.name.trim() || input.name.length > 100 || /[\x00-\x1f\x7f/\\]/.test(input.name))
        throw new ApiError(400, 'invalid_name', 'Укажите название ресурса без служебных символов');
      op.transport = input.transport;
      op.name = input.name.trim() + ' ' + op.id.slice(0, 8);
    }
    if (input.kind === 'yandex.refresh') this.require();
    this.save(op);
    try {
      return this.jobs.enqueue(owner, key, request, () => ({
        kind: input.kind,
        resource: this.resource,
        payload: { operation_id: op.id },
      }));
    } catch (error) {
      rmSync(this.opPath(op.id), { force: true });
      throw error;
    }
  }
  result(owner: string, id: string): YandexJobResult {
    const job = this.jobs.get(owner, id);
    if (job.resource !== this.resource || !job.kind.startsWith('yandex.'))
      throw new ApiError(404, 'not_found', 'Нет результата Яндекса');
    const op = this.load(job);
    return {
      state: job.state,
      reviewed: job.holds_lock === 0,
      step: op.step,
      error: op.error,
      resource: op.known,
      transport: op.transport,
      name: op.name,
      remote_logout: op.remote_logout,
    };
  }
  private finish(op: Operation, phase: Operation['phase']) {
    op.phase = phase;
    delete op.cookies;
    delete op.previous;
    delete op.user;
    this.save(op);
  }
  private writeIdentity(user: Identity) {
    atomicWrite(this.file('identity.json'), JSON.stringify({ ...user, checked_at: Date.now() }));
  }
  private async replace(op: Operation, session: Session, user: Identity) {
    this.verifyExpected(user);
    parseCookies(cookiesText(session.jar)).removeAllCookiesSync();
    op.previous = {
      user: this.read<Identity>('identity.json'),
      cookies: existsSync(this.file('cookies.txt')) ? privateRead(this.file('cookies.txt')).toString() : undefined,
    };
    const linked = this.nodes.linkedAccounts(this.id).filter((n) => n.transport === 'vyandex' && !n.deleted),
      states = await this.services.states(linked.map((n) => n.id));
    op.active = linked.filter((n) => states[n.id]?.active === 'active').map((n) => n.id);
    op.enabled = Object.fromEntries(op.active.map((id) => [id, states[id]!.enabled]));
    this.save(op);
    for (const n of linked) {
      if (!states[n.id] || !['active', 'inactive', 'failed'].includes(states[n.id]!.active))
        throw Error('Uncertain node state');
    }
    for (const id of op.active) await this.nodes.accountStop(id);
    atomicWrite(this.file('cookies.txt'), cookiesText(session.jar));
    this.writeIdentity(user);
    rmSync(this.file('logout.json'), { force: true });
    for (const node of linked)
      rmSync(join(this.registry.layout.nodeDirectory(node.id), 'cookies.json'), { force: true });
    for (const id of op.active) await this.nodes.accountStart(id, op.enabled?.[id] ?? true);
  }
  private async revert(op: Operation) {
    for (const id of op.active ?? []) {
      await this.nodes.accountStop(id);
      rmSync(join(this.registry.layout.nodeDirectory(id), 'cookies.json'), { force: true });
    }
    if (op.previous) {
      if (op.previous.cookies !== undefined) atomicWrite(this.file('cookies.txt'), op.previous.cookies);
      else rmSync(this.file('cookies.txt'), { force: true });
      if (op.previous.user) this.writeIdentity(op.previous.user);
      else rmSync(this.file('identity.json'), { force: true });
    }
    // After an uncertain operation leave affected nodes stopped for explicit review.
    this.finish(op, 'reverted');
  }
  private async logout(op: Operation) {
    const linked = this.nodes.linkedAccounts(this.id);
    op.active = linked.filter((n) => !n.deleted).map((n) => n.id);
    this.save(op);
    for (const id of op.active) await this.nodes.accountStop(id);
    let session: Session | undefined;
    const user = this.read<Identity>('identity.json');
    try {
      session = this.session();
    } catch {
      /* already absent */
    }
    try {
      op.remote_logout = 'pending';
      this.save(op);
      atomicWrite(this.file('logout.json'), JSON.stringify({ state: 'pending' }));
      rmSync(this.file('cookies.txt'), { force: true });
      for (const n of linked) rmSync(join(this.registry.layout.nodeDirectory(n.id), 'cookies.json'), { force: true });
      op.remote_logout = session && user && (await this.revoke(session, user.uid)) ? 'revoked' : 'unconfirmed';
    } finally {
      session?.clear();
      if (op.remote_logout === 'pending') op.remote_logout = 'unconfirmed';
      atomicWrite(this.file('logout.json'), JSON.stringify({ state: op.remote_logout ?? 'unconfirmed' }));
      this.save(op);
    }
  }
  async execute(job: StoredJob) {
    const op = this.load(job);
    op.phase = 'working';
    this.save(op);
    let session: Session | undefined;
    try {
      if (op.kind === 'yandex.logout') await this.logout(op);
      else {
        session = op.kind === 'yandex.upload' ? this.factory(op.cookies) : this.session();
        if (op.kind === 'yandex.refresh') {
          for (const n of this.nodes.linkedAccounts(this.id).filter((n) => n.transport === 'vyandex' && !n.deleted))
            await session.request(n.url);
        }
        const user = await identity(session);
        this.verifyExpected(user);
        if (op.kind === 'yandex.resource') {
          const creator = new Resources(session, user, (step, known) => {
            op.step = step;
            if (known) op.known = { ...op.known, ...known };
            this.save(op);
            this.jobs.update(job.id, 'running', step, true);
          });
          op.known = await creator.create(op.transport!, op.name!);
          // Do not overwrite shared credentials behind running receivers. Refresh is a separate job.
        } else await this.replace(op, session, user);
      }
      this.finish(op, 'complete');
    } catch (error) {
      if (op.kind === 'yandex.resource') {
        op.error =
          error instanceof ApiError
            ? error.message
            : 'Не удалось завершить создание ресурса. Проверьте результат перед повтором.';
        delete op.cookies;
        delete op.user;
        this.save(op);
        if (!op.step || op.step === 'checking_identity') {
          this.finish(op, 'reverted');
          throw new JobFailure('resource_preflight_failed');
        }
        throw error;
      }
      if (op.kind === 'yandex.logout') {
        throw error;
      }
      await this.revert(op);
      throw new JobFailure('account_operation_failed');
    } finally {
      session?.clear();
    }
  }
  async reconcile(job: StoredJob): Promise<boolean | 'safe'> {
    const op = this.load(job);
    if (op.phase === 'complete') return true;
    if (op.phase === 'reverted') return 'safe';
    if (op.phase === 'queued') {
      this.finish(op, 'reverted');
      return 'safe';
    }
    if (op.kind === 'yandex.resource') return false; // never repeat an external create
    if (op.kind === 'yandex.logout') {
      for (const n of this.nodes.linkedAccounts(this.id)) if (!n.deleted) await this.nodes.accountStop(n.id);
      rmSync(this.file('cookies.txt'), { force: true });
      for (const n of this.nodes.linkedAccounts(this.id))
        rmSync(join(this.registry.layout.nodeDirectory(n.id), 'cookies.json'), { force: true });
      op.remote_logout = 'unconfirmed';
      atomicWrite(this.file('logout.json'), JSON.stringify({ state: 'unconfirmed' }));
      this.finish(op, 'reverted');
      return 'safe';
    }
    await this.revert(op);
    return 'safe';
  }
  async acknowledge(owner: string, id: string) {
    const job = this.jobs.get(owner, id);
    if (job.resource !== this.resource || job.state !== 'interrupted')
      throw new ApiError(409, 'not_interrupted', 'Нет прерванной операции аккаунта');
    if (this.recovering) throw new ApiError(409, 'account_busy', 'Проверка уже выполняется');
    this.recovering = true;
    try {
      const result = await this.reconcile(job);
      this.jobs.update(
        job.id,
        result === true ? 'succeeded' : 'interrupted',
        result === true ? 'reconciled' : 'result_reviewed',
        false,
      );
      return { ok: true };
    } finally {
      this.recovering = false;
    }
  }
  async recoverBlocked() {
    const job = this.registry.transaction((db) =>
      one<StoredJob>(db, "SELECT * FROM jobs WHERE resource=? AND holds_lock=1 AND state='interrupted'", this.resource),
    );
    if (!job) return { ok: true };
    return this.acknowledge(job.owner, job.id);
  }
  handlers(): Record<string, JobHandler> {
    const handler: JobHandler = {
      uncertain: true,
      run: (job) => this.execute(job),
      reconcile: (job) => this.reconcile(job),
      cancel: async (job) => {
        await this.reconcile(job);
      },
    };
    return Object.fromEntries(
      ['yandex.upload', 'yandex.refresh', 'yandex.logout', 'yandex.resource'].map((kind) => [kind, handler]),
    );
  }
}
