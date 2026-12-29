import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountProvider } from '../../shared/models.js';
import {
  mailruConfigured,
  saveMailruProfile,
  loadMaxProfile,
  requireProfile,
  saveMaxProfile,
  type MaxProfile,
} from './account-profiles.js';
import { ApiError } from './errors.js';
import { Jobs, resourceLocked, type JobHandler, type StoredJob } from './jobs.js';
import { syncDirectory } from './node-files.js';
import { Cups, cupsConfigured } from './cups.js';
import { Nodes } from './nodes.js';
import { Registry } from './registry.js';
import { YandexAccount } from './yandex/account.js';
import { YandexLogin } from './yandex/login.js';
import { MaxLogin } from './max-login.js';
import type { MailruCredentials } from './mailru-web.js';
import { WebLogin, type WebProvider, type WebAction } from './web-login.js';

export class Accounts {
  private sessions = new Map<string, YandexAccount>();
  private logins = new Map<string, YandexLogin>();
  private readonly maxLogouts = new Set<string>();

  readonly cups: Cups;
  constructor(
    private registry: Registry,
    private nodes: Nodes,
    private jobs: Jobs,
    private ownerValid: (owner: string) => boolean,
    private maxLogin = new MaxLogin(),
    private webLogin = new WebLogin(),
  ) {
    this.cups = new Cups(registry, jobs);
    for (const name of readdirSync(registry.layout.accounts)) {
      const match = /^deleting-(yandex|[a-f0-9]{32})$/.exec(name);
      if (match) this.finishDeletion(match[1]!);
    }
    nodes.maxLogoutPending = (id) => this.maxLogouts.has(id);
    nodes.requireYandexSession = (id) => {
      const account = this.yandex(id);
      account.assertAvailable();
      account.require();
    };
  }

  yandex(id: string) {
    requireProfile(this.registry, id, 'yandex');
    let account = this.sessions.get(id);
    if (!account) {
      account = new YandexAccount(this.registry, this.nodes, this.jobs, undefined, undefined, undefined, id);
      this.sessions.set(id, account);
    }
    return account;
  }

  login(id: string) {
    const account = this.yandex(id);
    let login = this.logins.get(id);
    if (!login) {
      login = new YandexLogin((user) => account.verifyExpected(user), this.ownerValid);
      this.logins.set(id, login);
    }
    return login;
  }

  cancelOwner(owner: string) {
    for (const login of this.logins.values()) login.cancelOwner(owner);
    this.maxLogin.cancelOwner(owner);
    this.webLogin.cancelOwner(owner);
  }
  close() {
    for (const login of this.logins.values()) login.close();
    this.maxLogin.close();
    this.webLogin.close();
  }

  handlers(): Record<string, JobHandler> {
    const target = (job: StoredJob) => this.yandex(job.resource.slice('account:'.length));
    const handler: JobHandler = {
      uncertain: true,
      run: (job) => target(job).execute(job),
      reconcile: (job) => target(job).reconcile(job),
      cancel: async (job) => {
        await target(job).reconcile(job);
      },
    };
    return Object.fromEntries(
      ['yandex.upload', 'yandex.refresh', 'yandex.logout', 'yandex.resource'].map((kind) => [kind, handler]),
    );
  }

  create(provider: AccountProvider, name: string) {
    if (!name.trim()) throw new ApiError(400, 'invalid_name', 'Укажите название аккаунта');
    return this.registry.createAccount(provider, name);
  }

  changing() {
    return this.maxLogouts.size > 0 || this.cups.loggingIn();
  }
  list(unreadable = new Set<string>()) {
    const links = this.nodes.accountLinks(unreadable);
    const names = new Map(this.registry.listNodes().map((node) => [node.id, node.name]));
    return this.registry.listAccounts().map((profile) => {
      const linked_nodes = (links.get(profile.id) ?? []).map((n) => ({
        id: n.id,
        name: names.get(n.id) ?? n.id,
        deleted: n.deleted,
      }));
      const nodes = linked_nodes.map((n) => n.id);
      if (profile.provider === 'yandex') return { ...profile, linked_nodes, ...this.yandex(profile.id).status(nodes) };
      if (profile.provider === 'cups')
        return {
          ...profile,
          linked_nodes,
          nodes,
          configured: cupsConfigured(this.registry, profile.id),
          busy: this.cups.busy(profile.id),
        };
      if (profile.provider === 'mailru')
        return { ...profile, linked_nodes, nodes, configured: mailruConfigured(this.registry, profile.id) };
      const credentials = loadMaxProfile(this.registry, profile.id);
      return {
        ...profile,
        linked_nodes,
        configured: !!credentials,
        busy: this.maxLogouts.has(profile.id),
        viewer_id: credentials?.viewer_id,
        nodes,
      };
    });
  }

  private assertUnused(id: string) {
    if (this.maxLogouts.has(id)) throw new ApiError(409, 'account_busy', 'Дождитесь выхода из MAX');
    if (this.nodes.hasPendingAccountJob(id) || this.nodes.linkedAccounts(id).length)
      throw new ApiError(409, 'account_in_use', 'Аккаунт используется нодой или её заданием');
  }

  private assertMailruIdle(id: string) {
    const active = this.registry.transaction((db) => resourceLocked(db, 'account:' + id));
    if (active) throw new ApiError(409, 'account_busy', 'Дождитесь создания документа Mail.ru');
  }

  setMailru(id: string, cookies: string) {
    this.assertMailruIdle(id);
    requireProfile(this.registry, id, 'mailru');
    saveMailruProfile(this.registry, id, cookies);
    this.webLogin.cancel(id);
    return { ok: true };
  }

  setMax(id: string, profile: MaxProfile) {
    requireProfile(this.registry, id, 'max');
    this.assertUnused(id);
    saveMaxProfile(this.registry, id, profile);
    return { ok: true };
  }

  async startMaxLogin(owner: string, id: string, phone: string) {
    requireProfile(this.registry, id, 'max');
    this.assertUnused(id);
    return this.maxLogin.start(owner, id, phone);
  }

  async confirmMaxLogin(owner: string, id: string, attempt: string, code: string) {
    requireProfile(this.registry, id, 'max');
    this.assertUnused(id);
    const profile = await this.maxLogin.confirm(owner, id, attempt, code);
    this.setMax(id, profile);
    return { ok: true, viewer_id: profile.viewer_id };
  }

  async startMaxWeb(owner: string, id: string, phone: string) {
    requireProfile(this.registry, id, 'max');
    this.assertUnused(id);
    return this.webLogin.start(owner, id, phone);
  }

  startMailruWeb(owner: string, id: string, credentials?: MailruCredentials) {
    requireProfile(this.registry, id, 'mailru');
    this.assertMailruIdle(id);
    return this.webLogin.startMailru(owner, id, credentials);
  }

  async frameWeb(owner: string, provider: WebProvider, id: string, attempt: string) {
    requireProfile(this.registry, id, provider);
    if (provider === 'max') this.assertUnused(id);
    const result = await this.webLogin.frame(owner, id, attempt, provider);
    if (result.stage !== 'done') return result;
    if (!this.ownerValid(owner)) throw new ApiError(401, 'login_required', 'Нужно войти');
    if ('cookies' in result) this.setMailru(id, result.cookies);
    else this.setMax(id, result.profile);
    return { stage: 'done' as const };
  }

  inputWeb(owner: string, provider: WebProvider, id: string, attempt: string, action: WebAction) {
    requireProfile(this.registry, id, provider);
    if (provider === 'max') this.assertUnused(id);
    return this.webLogin.input(owner, id, attempt, action, provider);
  }

  cancelWeb(owner: string, provider: WebProvider, id: string, attempt: string) {
    requireProfile(this.registry, id, provider);
    this.webLogin.cancelAttempt(owner, id, attempt);
    return { ok: true };
  }

  private finishDeletion(id: string) {
    const directory = this.registry.layout.accountDirectory(id);
    const staged = join(this.registry.layout.accounts, 'deleting-' + id);
    if (existsSync(staged)) {
      if (this.registry.getAccount(id)) renameSync(staged, directory);
      else rmSync(staged, { recursive: true });
      syncDirectory(this.registry.layout.accounts);
    }
  }

  private prepareRemoval(id: string, provider: AccountProvider) {
    if (provider === 'yandex') this.yandex(id).assertAvailable();
    if (provider === 'cups' && this.cups.busy(id))
      throw new ApiError(409, 'account_busy', 'Дождитесь операции Cups.online.');
    if (provider === 'mailru') this.assertMailruIdle(id);
    this.assertUnused(id);
    this.logins.get(id)?.close();
    this.maxLogin.cancel(id);
    this.webLogin.cancel(id);
    this.logins.delete(id);
    this.sessions.delete(id);
  }

  async logout(id: string, localOnly = false) {
    const { provider } = requireProfile(this.registry, id);
    if (provider === 'yandex') throw new ApiError(400, 'wrong_provider', 'Используйте выход из Яндекса');
    if (localOnly && provider !== 'max')
      throw new ApiError(400, 'wrong_provider', 'Этот вариант выхода доступен только для MAX');
    this.prepareRemoval(id, provider);
    if (provider === 'max' && !localOnly) {
      const profile = loadMaxProfile(this.registry, id);
      if (profile) {
        this.maxLogouts.add(id);
        try {
          await this.maxLogin.logout(profile, (updated) => saveMaxProfile(this.registry, id, updated));
        } catch {
          throw new ApiError(
            502,
            'max_logout_unconfirmed',
            'MAX не подтвердил выход. Данные входа остались в панели. Повторите попытку или удалите данные только из панели. В этом случае сессия MAX может остаться активной.',
          );
        } finally {
          this.maxLogouts.delete(id);
        }
      }
    }
    const directory = this.registry.layout.accountDirectory(id);
    const file = join(directory, { max: 'max.json', mailru: 'mailru.json', cups: 'cups.json' }[provider]);
    if (existsSync(file)) {
      rmSync(file);
      syncDirectory(directory);
    }
    return { ok: true };
  }

  remove(id: string) {
    this.prepareRemoval(id, requireProfile(this.registry, id).provider);
    const directory = this.registry.layout.accountDirectory(id);
    const staged = join(this.registry.layout.accounts, 'deleting-' + id);
    try {
      if (existsSync(directory)) {
        renameSync(directory, staged);
        syncDirectory(this.registry.layout.accounts);
      }
      this.registry.transaction((db) => db.prepare('DELETE FROM accounts WHERE id=?').run(id));
    } finally {
      this.finishDeletion(id);
    }
    return { ok: true };
  }
}
