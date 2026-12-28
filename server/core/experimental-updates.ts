import { existsSync } from 'node:fs';
import type { ExperimentalPreview } from '../../shared/models.js';
import { digest } from './auth.js';
import { architecture, EngineError, type Engines } from './engine.js';
import { BUILDER_SOCKET, devName, devVersion, upstreamRevision, type Revision } from './experimental.js';
import { ApiError } from './errors.js';
import { JobFailure, type Jobs, type JobHandler } from './jobs.js';
import type { Nodes } from './nodes.js';
import type { Registry } from './registry.js';
import { all, exists } from './sql.js';
import { parseOwn } from './json.js';

export class ExperimentalUpdates {
  private cached?: Revision;
  private pending?: Promise<Revision>;
  private timer?: NodeJS.Timeout;
  constructor(
    private registry: Registry,
    private engines: Engines,
    private nodes: Nodes,
    private jobs: Jobs,
    private fetchRevision = upstreamRevision,
  ) {}
  /** Whether this device can compile the engine at all; a development panel cannot. */
  canBuild() {
    return existsSync(BUILDER_SOCKET);
  }
  start() {
    if (!this.canBuild()) return;
    const check = () => void this.check().catch(() => {});
    check();
    this.timer = setInterval(check, 6 * 3600000);
    this.timer.unref();
  }
  close() {
    clearInterval(this.timer);
  }
  async check() {
    this.pending ??= this.fetchRevision().finally(() => {
      this.pending = undefined;
    });
    this.cached = await this.pending;
    return this.preview(this.cached);
  }
  current(installed = this.engines.list()) {
    return this.cached ? this.preview(this.cached, installed) : null;
  }
  private preview(catalog: Revision, packages = this.engines.list()): ExperimentalPreview {
    const installed = packages.filter((e) => e.architecture === architecture() && devVersion.test(e.version));
    if (installed.length > 1) throw new EngineError('experimental_cleanup', 'Multiple installations');
    const previous = installed[0]?.version ?? null;
    const nodes = this.registry.transaction((db) =>
      all<ExperimentalPreview['nodes'][number]>(
        db,
        'SELECT n.id,n.name,m.lifecycle FROM managed_nodes m JOIN nodes n ON n.id=m.node_id WHERE m.engine_version=? ORDER BY n.id',
        previous,
      ),
    );
    const { commit, date, passed, message } = catalog;
    return {
      version: devName(catalog),
      commit,
      date,
      passed,
      message,
      previous,
      nodes,
      confirm: digest(JSON.stringify([catalog, previous, nodes])),
    };
  }
  enqueue(owner: string, key: string, confirm: string) {
    const replay = this.jobs.replay(owner, key, confirm);
    if (replay) return replay;
    const plan = this.current();
    if (!plan || plan.confirm !== confirm || plan.previous === plan.version)
      throw new ApiError(409, 'experimental_changed', 'Обновите список сборок и подтвердите замену заново');
    return this.jobs.enqueue(owner, key, confirm, () => ({
      kind: 'engine.experimental',
      resource: 'engine',
      payload: { confirm, version: plan.version, previous: plan.previous ?? '' },
    }));
  }
  handler(): JobHandler {
    return {
      uncertain: false,
      run: async (job) => {
        const { confirm } = parseOwn<{ confirm: string }>(job.payload);
        try {
          const catalog = await this.fetchRevision();
          const plan = this.preview(catalog);
          if (plan.confirm !== confirm) throw new EngineError('experimental_changed', 'Preview expired');
          await this.engines.replaceExperimental(
            catalog,
            plan.previous,
            async () => {
              if (this.preview(catalog).confirm !== confirm)
                throw new EngineError('experimental_changed', 'Nodes changed');
              if (
                plan.previous &&
                this.registry.transaction((db) =>
                  exists(
                    db,
                    "SELECT 1 FROM jobs j JOIN managed_nodes m ON j.resource='node:'||m.node_id WHERE j.holds_lock=1 AND (m.engine_version=? OR j.kind IN ('node.engine','node.engine-rollback'))",
                    plan.previous,
                  ),
                )
              )
                throw new EngineError('engine_busy', 'Node operation pending');
              this.jobs.update(job.id, 'running', 'replacing', true);
              if (plan.previous)
                await this.nodes.purgeExperimental(
                  plan.nodes.map((n) => n.id),
                  plan.previous,
                );
            },
            (phase) => this.jobs.update(job.id, 'running', phase, true),
          );
          this.cached = catalog;
        } catch (e) {
          if (e instanceof EngineError) throw new JobFailure(e.code);
          throw e;
        }
      },
      reconcile: async (job) => {
        const { version, previous } = parseOwn<{ version: string; previous: string }>(job.payload);
        if (!devVersion.test(version) || !this.engines.verify(version)) return false;
        if (
          previous &&
          previous !== version &&
          !this.registry.transaction((db) => exists(db, 'SELECT 1 FROM managed_nodes WHERE engine_version=?', previous))
        )
          this.engines.removePrevious(previous);
        return true;
      },
    };
  }
}
