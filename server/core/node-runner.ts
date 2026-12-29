import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Registry } from './registry.js';
import { Engines } from './engine.js';
import { configs, resourceHash, maxTokenHash } from './adapters.js';
import { Jobs, JobFailure, type JobHandler, type StoredJob } from './jobs.js';
import { atomicWrite, identifier, privateRead, publishRevision, switchRevision, syncDirectory } from './node-files.js';
import { ListedServiceStates, type NodeServices } from './node-services.js';
import { one } from './sql.js';
import { errorKind, log } from './log.js';
import { failure, NodeStore, type Operation, type Row } from './node-store.js';
import { parseOwn } from './json.js';

/**
 * Runs node jobs and puts nodes back after failures: publishes revisions, switches engines,
 * starts and stops services, and reverts an operation whose outcome is not proven.
 */
export class NodeRunner {
  private readonly reconciling = new Set<string>();
  private readonly registry: Registry;
  constructor(
    private store: NodeStore,
    private engines: Engines,
    private jobs: Jobs,
    private services: NodeServices,
    private listedStates: ListedServiceStates,
    /** Waits until L3 is ready; nodes in L3 mode need it before they start. */
    private requireL3: () => Promise<void>,
    private startTimeout: number,
  ) {
    this.registry = store.registry;
  }
  /** A blocked job of the node is being checked: new jobs must wait. */
  isReconciling(id: string) {
    return this.reconciling.has(id);
  }
  private setDesired(id: string, value: 'running' | 'stopped') {
    this.registry.transaction((db) =>
      db
        .prepare("UPDATE nodes SET desired_state=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
        .run(value, id),
    );
  }
  private async stop(id: string, preserveEnabled?: boolean) {
    this.listedStates.invalidate();
    try {
      await this.services.control(preserveEnabled === undefined ? 'stop' : 'pause', id);
    } finally {
      this.listedStates.invalidate();
    }
    const state = (await this.services.states([id]))[id];
    if (!state || !['inactive', 'failed'].includes(state.active) || state.enabled !== (preserveEnabled ?? false))
      throw Error('Stop was not confirmed');
    if (preserveEnabled === undefined) this.setDesired(id, 'stopped');
  }
  private async start(id: string, enable = true) {
    if (this.store.row(id).mode === 'l3') await this.requireL3();
    this.setDesired(id, 'running');
    this.listedStates.invalidate();
    try {
      await this.services.control(enable ? 'start' : 'restart', id);
    } finally {
      this.listedStates.invalidate();
    }
    await this.waitRunning(id, enable);
  }
  /** Waits until the node's service is active, with the given autostart if any, and its core answers. */
  private async waitRunning(id: string, enable?: boolean) {
    const deadline = Date.now() + this.startTimeout;
    while (Date.now() < deadline) {
      const state = (await this.services.states([id]))[id];
      if (state?.active === 'failed' || state?.active === 'inactive') throw Error('Service failed');
      if (state?.active === 'active' && (enable === undefined || state.enabled === enable)) {
        try {
          if ((await this.services.health(id)).running) return;
        } catch {
          /* still starting */
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw Error('Core startup timed out');
  }
  private retainClaim(row: Row) {
    const extra =
      row.revision && existsSync(this.store.revisionPath(row, 'max.json'))
        ? maxTokenHash(this.store.readMax(row))
        : row.resource_hash;
    this.registry.transaction((db) =>
      db
        .prepare('DELETE FROM node_resources WHERE node_id=? AND resource_hash NOT IN (?,?)')
        .run(row.node_id, row.resource_hash, extra),
    );
  }
  private async apply(op: Operation) {
    const directory = this.store.directory(op.node_id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const rendered = configs(op.settings!, op.node_id, op.max);
    const files: Record<string, string> = {
      'settings.json': JSON.stringify(op.settings),
      'channel.key': op.key! + '\n',
      'node.conf': rendered.server,
      'client.conf': rendered.client,
    };
    if (op.cookies) files['yandex-cookies.txt'] = op.cookies;
    if (op.settings!.account_id && op.settings!.transport !== 'cupsonline')
      files['account-id'] = op.settings!.account_id + '\n';
    if (op.max) files['max.json'] = JSON.stringify(op.max);
    publishRevision(directory, op.revision!, files);
    const engine = join(directory, 'engine');
    if (!existsSync(engine)) symlinkSync(this.store.enginePath(op.previous.engine_version), engine);
    switchRevision(directory, op.revision!);
    this.registry.transaction((db) =>
      db
        .prepare(
          "UPDATE managed_nodes SET revision=?,mode=?,resource_hash=?,lifecycle='ready',last_error=NULL WHERE node_id=?",
        )
        .run(op.revision!, op.settings!.mode, resourceHash(op.settings!), op.node_id),
    );
  }
  private switchEngine(id: string, version: string, previous?: string) {
    this.engines.verify(version);
    const path = join(this.store.directory(id), 'engine'),
      temporary = path + '-' + identifier();
    symlinkSync(this.store.enginePath(version), temporary);
    try {
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    this.registry.transaction((db) => {
      db.prepare('UPDATE managed_nodes SET engine_version=? WHERE node_id=?').run(version, id);
      if (previous)
        db.prepare(
          'INSERT INTO node_engine_history VALUES (?,?) ON CONFLICT(node_id) DO UPDATE SET previous=excluded.previous',
        ).run(id, previous);
      else db.prepare('DELETE FROM node_engine_history WHERE node_id=?').run(id);
    });
  }
  async execute(job: StoredJob) {
    const op = this.store.loadOperation(job);
    if (op.phase === 'complete') return;
    const row = this.store.row(op.node_id);
    if (!['node.create', 'node.duplicate', 'node.stop', 'node.delete'].includes(op.kind)) {
      try {
        this.store.clean(row);
      } catch {
        this.retainClaim(row);
        throw new JobFailure('external_edit');
      }
    }
    const updating = op.kind === 'node.configure' || !!op.targetEngine;
    let actual;
    try {
      actual = (await this.services.states([op.node_id]))[op.node_id];
    } catch (error) {
      if (!updating) throw error;
      log.debug({ node: op.node_id, cause: errorKind(error) }, 'node service state unavailable');
    }
    if (updating && (!actual || !['active', 'inactive', 'failed'].includes(actual.active))) {
      this.retainClaim(row);
      throw new JobFailure('service_unstable');
    }
    op.wasRunning = actual?.active === 'active';
    op.wasEnabled = actual?.enabled ?? false;
    op.phase = 'working';
    this.store.saveOperation(op);
    try {
      if (op.targetEngine) {
        await this.stop(op.node_id, op.wasEnabled);
        this.switchEngine(op.node_id, op.targetEngine, op.previous.engine_version);
        if (op.wasRunning) await this.restartInPlace(op.node_id, op.wasEnabled);
      } else if (op.settings) {
        if (op.kind === 'node.configure') {
          await this.stop(op.node_id, op.wasEnabled);
          const cookie = join(this.store.directory(op.node_id), 'cookies.json');
          op.runtimeCookies = existsSync(cookie) ? privateRead(cookie).toString() : undefined;
          const old = this.store.readSettings(op.previous);
          if (old.transport === 'mailru') {
            const stamp = join(this.store.directory(op.node_id), 'mailru-seed');
            op.mailruSeed = existsSync(stamp) ? privateRead(stamp, 256).toString() : undefined;
          }
          op.runtimeSaved = true;
          this.store.saveOperation(op);
          if (old.transport !== 'mailru' || old.url !== op.settings.url || old.account_id !== op.settings.account_id)
            rmSync(cookie, { force: true });
        }
        await this.apply(op);
        if (op.kind === 'node.configure') {
          if (op.wasRunning) await this.restartInPlace(op.node_id, op.wasEnabled);
        } else if (op.start || op.wasRunning) await this.start(op.node_id);
        this.retainClaim(this.store.row(op.node_id));
      } else if (op.kind === 'node.start') {
        await this.start(op.node_id);
      } else if (op.kind === 'node.stop') {
        await this.stop(op.node_id);
      } else if (op.kind === 'node.restart') {
        await this.stop(op.node_id);
        await this.start(op.node_id);
      } else if (op.kind === 'node.delete') {
        await this.stop(op.node_id);
        this.registry.transaction((db) => {
          db.prepare("UPDATE managed_nodes SET lifecycle='deleted',last_error=NULL WHERE node_id=?").run(op.node_id);
          db.prepare('DELETE FROM node_resources WHERE node_id=?').run(op.node_id);
        });
      } else if (op.kind === 'node.restore') {
        await this.stop(op.node_id);
        this.registry.transaction((db) =>
          db.prepare("UPDATE managed_nodes SET lifecycle='ready',last_error=NULL WHERE node_id=?").run(op.node_id),
        );
      } else throw Error('Unknown node operation');
      if (['node.start', 'node.restart'].includes(op.kind))
        this.registry.transaction((db) =>
          db.prepare("UPDATE managed_nodes SET lifecycle='ready' WHERE node_id=?").run(op.node_id),
        );
      this.store.setError(op.node_id, null);
      delete op.runtimeCookies;
      op.phase = 'complete';
      this.store.saveOperation(op);
    } catch {
      await this.revert(op);
      throw new JobFailure(
        op.kind === 'node.configure' || op.targetEngine
          ? 'update_reverted'
          : op.kind === 'node.start' || op.kind === 'node.restart' || op.start
            ? 'start_failed'
            : 'node_operation_failed',
      );
    }
  }
  private async revert(op: Operation) {
    // Do not release the job resource lock if stopping cannot be proven.
    await this.stop(op.node_id, op.kind === 'node.configure' || op.targetEngine ? op.wasEnabled : undefined);
    const previous = op.previous;
    if (op.targetEngine) {
      this.switchEngine(op.node_id, previous.engine_version, op.previousEngineHistory);
      this.store.setError(op.node_id, 'update_reverted');
      if (op.wasRunning) {
        try {
          await this.restartInPlace(op.node_id, op.wasEnabled);
        } catch {
          await this.stop(op.node_id);
          this.store.setError(op.node_id, 'previous_start_failed');
        }
      }
    } else if (op.kind === 'node.configure') {
      switchRevision(this.store.directory(op.node_id), previous.revision!);
      if (op.runtimeSaved) {
        const path = join(this.store.directory(op.node_id), 'cookies.json');
        if (op.runtimeCookies !== undefined) atomicWrite(path, op.runtimeCookies);
        else rmSync(path, { force: true });
        if (op.settings?.transport === 'mailru') {
          const stamp = join(this.store.directory(op.node_id), 'mailru-seed');
          if (op.mailruSeed) atomicWrite(stamp, op.mailruSeed);
          else rmSync(stamp, { force: true });
        }
      }
      this.registry.transaction((db) => {
        this.store.claim(db, previous.resource_hash, op.node_id);
        if (existsSync(this.store.revisionPath(previous, 'max.json')))
          this.store.claim(db, maxTokenHash(this.store.readMax(previous)), op.node_id);
        db.prepare(
          'UPDATE managed_nodes SET revision=?,mode=?,resource_hash=?,lifecycle=?,last_error=? WHERE node_id=?',
        ).run(
          previous.revision,
          previous.mode,
          previous.resource_hash,
          previous.lifecycle,
          'update_reverted',
          op.node_id,
        );
      });
      this.retainClaim(previous);
      if (op.wasRunning) {
        try {
          await this.restartInPlace(op.node_id, op.wasEnabled);
        } catch {
          await this.stop(op.node_id);
          this.store.setError(op.node_id, 'previous_start_failed');
        }
      }
    } else if (op.kind === 'node.create' || op.kind === 'node.duplicate') {
      this.registry.transaction((db) =>
        db
          .prepare("UPDATE managed_nodes SET lifecycle='error',last_error='start_failed' WHERE node_id=?")
          .run(op.node_id),
      );
    } else if (op.kind === 'node.restore') {
      this.registry.transaction((db) => {
        db.prepare("UPDATE managed_nodes SET lifecycle='deleted' WHERE node_id=?").run(op.node_id);
        db.prepare('DELETE FROM node_resources WHERE node_id=?').run(op.node_id);
      });
    } else this.store.setError(op.node_id, 'operation_failed');
    delete op.runtimeCookies;
    op.phase = 'reverted';
    this.store.saveOperation(op);
  }
  async reconcile(job: StoredJob): Promise<boolean | 'safe'> {
    if (job.kind === 'node.purge') {
      await this.purge(job);
      return true;
    }
    const op = this.store.loadOperation(job);
    if (op.phase === 'reverted') return 'safe';
    if (op.phase === 'complete') {
      const row = this.store.row(op.node_id);
      const state = (await this.services.states([op.node_id]))[op.node_id];
      const desired = this.registry.listNodes().find((n) => n.id === op.node_id)!.desired_state;
      const updating = op.kind === 'node.configure' || !!op.targetEngine;
      const running = updating ? op.wasRunning : desired === 'running';
      const enabled = updating ? op.wasEnabled : running;
      if (!running && ['inactive', 'failed'].includes(state?.active ?? '') && state?.enabled === enabled) return true;
      if (running && row.lifecycle !== 'deleted' && state?.active === 'active' && state.enabled === enabled) {
        try {
          this.store.clean(row);
          if ((await this.services.health(op.node_id)).running) return true;
        } catch (error) {
          // Uncertain: the job is not confirmed.
          log.debug({ node: op.node_id, cause: errorKind(error) }, 'node job check failed');
        }
      }
    }
    if (op.phase === 'queued') {
      if (op.kind === 'node.create' || op.kind === 'node.duplicate')
        this.registry.transaction((db) =>
          db
            .prepare("UPDATE managed_nodes SET lifecycle='error',last_error='interrupted' WHERE node_id=?")
            .run(op.node_id),
        );
      else if (op.kind === 'node.restore')
        this.registry.transaction((db) => db.prepare('DELETE FROM node_resources WHERE node_id=?').run(op.node_id));
      else this.retainClaim(op.previous);
      op.phase = 'reverted';
      this.store.saveOperation(op);
      return 'safe';
    }
    // Recovery is conservative: no automatic start after an unknown result.
    op.wasRunning = false;
    delete op.wasEnabled;
    await this.revert(op);
    return 'safe';
  }
  async recoverBlocked(id: string) {
    this.store.row(id);
    if (this.reconciling.has(id)) throw failure('resource_busy', 'Проверка уже выполняется');
    const job = this.registry.transaction((db) =>
      one<StoredJob>(db, 'SELECT * FROM jobs WHERE resource=? AND holds_lock=1', 'node:' + id),
    );
    if (!job) return { ok: true };
    if (job.state !== 'interrupted') throw failure('resource_busy', 'Дождитесь текущего задания');
    this.reconciling.add(id);
    try {
      const result = await this.reconcile(job);
      this.jobs.update(
        job.id,
        result === true ? 'succeeded' : 'interrupted',
        result === true ? 'reconciled' : 'result_unknown',
        false,
      );
      return { ok: true };
    } finally {
      this.reconciling.delete(id);
    }
  }
  async accountStop(id: string) {
    await this.stop(id);
  }
  /**
   * Restarts a running node's service in place. Autostart and the desired state are left as they
   * are, so an interruption at any point leaves a node systemd brings back by itself.
   */
  async restartInPlace(id: string, enabled?: boolean) {
    const row = this.store.row(id);
    this.store.clean(row);
    if (row.lifecycle === 'deleted') throw Error('Deleted node');
    if (row.mode === 'l3') await this.requireL3();
    this.listedStates.invalidate();
    try {
      await this.services.control('restart', id);
    } finally {
      this.listedStates.invalidate();
    }
    await this.waitRunning(id, enabled);
  }
  async accountStart(id: string, enabled = true) {
    const row = this.store.row(id);
    this.store.clean(row);
    if (row.lifecycle === 'deleted') throw Error('Deleted node');
    await this.start(id, enabled);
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
    return {
      'node.purge': {
        uncertain: true,
        run: (job) => this.purge(job),
        reconcile: async (job) => {
          await this.purge(job);
          return true;
        },
      },
      ...Object.fromEntries(
        [
          'node.create',
          'node.duplicate',
          'node.configure',
          'node.start',
          'node.stop',
          'node.restart',
          'node.delete',
          'node.restore',
          'node.engine',
          'node.engine-rollback',
        ].map((kind) => [kind, handler]),
      ),
    };
  }
  private async purge(job: StoredJob) {
    const id = parseOwn<{ node_id: string }>(job.payload).node_id;
    const present = this.registry.transaction((db) =>
      one<Pick<Row, 'lifecycle'>>(db, 'SELECT lifecycle FROM managed_nodes WHERE node_id=?', id),
    );
    if (!present) return; // A crash after the transaction is already a completed deletion.
    if (present.lifecycle !== 'deleted') throw failure('not_deleted', 'Сначала удалите ноду');
    await this.stop(id);
    this.removeStopped(id);
  }
  async purgeExperimental(ids: string[], version: string) {
    for (const id of ids) {
      if (this.store.row(id).engine_version !== version) throw Error('Engine changed');
      await this.stop(id);
    }
    for (const id of ids) this.removeStopped(id);
    this.registry.transaction((db) => db.prepare('DELETE FROM node_engine_history WHERE previous=?').run(version));
  }
  private removeStopped(id: string) {
    const directory = this.store.directory(id);
    // Prove the process is stopped and autostart disabled before removing keys.
    rmSync(directory, { recursive: true, force: true });
    syncDirectory(this.registry.layout.nodes);
    this.registry.transaction((db) => {
      for (const table of ['node_resources', 'node_engine_history', 'managed_nodes'])
        db.prepare('DELETE FROM ' + table + ' WHERE node_id=?').run(id);
      db.prepare('DELETE FROM nodes WHERE id=?').run(id);
    });
    this.listedStates.invalidate();
  }
}
