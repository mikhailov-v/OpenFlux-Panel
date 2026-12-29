import { ExperimentalUpdates } from './experimental-updates.js';
import { Metrics } from './metrics.js';
import type { DeviceNode } from '../../shared/metrics.js';
import { Setup } from './setup.js';
import { Nodes } from './nodes.js';
import { Registry } from './registry.js';
import { Auth } from './auth.js';
import { Engines, EngineError, architecture } from './engine.js';
import { PanelInstaller } from './panel-installer.js';
import { PanelUpdates } from './panel-updates.js';
import { log } from './log.js';
import { Jobs, JobFailure, JobRunner, type StoredJob, type JobHandler } from './jobs.js';
import { Watchdog, WATCHDOG_OWNER } from './watchdog.js';
import { MailruDocuments } from './mailru-documents.js';
import { Accounts } from './accounts.js';
import { all } from './sql.js';

/** Every service of the panel, wired together. Built once per installation in the backend worker. */
export interface Panel {
  installation: string;
  registry: Registry;
  auth: Auth;
  jobs: Jobs;
  engines: Engines;
  experimental: ExperimentalUpdates;
  panelUpdates: PanelUpdates;
  setup: Setup;
  metrics: Metrics;
  nodes: Nodes;
  accounts: Accounts;
  mailruDocuments: MailruDocuments;
  watchdog: Watchdog;
  runner: JobRunner;
  /** Stops background work and closes the database. */
  close(): Promise<void>;
}

/**
 * Opens an installation: creates the services, recovers jobs interrupted by a restart
 * and starts the job runner and the watchdog.
 */
export async function createPanel(installation: string): Promise<Panel> {
  const registry = new Registry(installation);
  const installer =
    process.env.PANEL_WEB_UPDATE === installation && installation === '/var/lib/openflux-panel'
      ? new PanelInstaller()
      : undefined;
  const auth = new Auth(registry),
    jobs = new Jobs(registry, Date.now, () => !!installer?.busy()),
    engines = new Engines(installation),
    setup = new Setup();
  const panelUpdates = new PanelUpdates(registry.layout.data, fetch, Date.now, undefined, installer);
  // Device metadata comes from the registry, without a full node/service inventory.
  const metrics = new Metrics(installation, () => deviceNodes(registry));
  const nodes = new Nodes(registry, engines, jobs);
  nodes.requireL3 = () => setup.require();
  const experimental = new ExperimentalUpdates(registry, engines, nodes, jobs);
  const accounts = new Accounts(registry, nodes, jobs, (owner) => auth.validOwner(owner));
  const mailruDocuments = new MailruDocuments(registry, jobs);
  const watchdog = new Watchdog(registry, jobs, nodes, () =>
    registry
      .listAccounts()
      .filter((a) => a.provider === 'yandex')
      .map((a) => accounts.yandex(a.id)),
  );
  const handlers: Record<string, JobHandler> = {
    'engine.experimental': experimental.handler(),
    'cups.resource': accounts.cups.handler(),
    'mailru.resource': mailruDocuments.handler(),
    ...nodes.handlers(),
    ...accounts.handlers(),
    ...watchdog.handlers(),
    ...deviceHandlers(registry, jobs, engines, setup),
  };
  const runner = new JobRunner(jobs, handlers, (owner) => owner === WATCHDOG_OWNER || auth.validOwner(owner));
  // A dead download process may have left the engine file lock behind. Active CLI owners are never interrupted.
  try {
    engines.recover();
  } catch (error) {
    log.warn({ err: error }, 'engine lock needs manual inspection');
  }
  await runner.recover();
  runner.wake();
  watchdog.start(() => runner.wake());
  panelUpdates.start();
  experimental.start();
  return {
    installation,
    registry,
    auth,
    jobs,
    engines,
    experimental,
    panelUpdates,
    setup,
    metrics,
    nodes,
    accounts,
    mailruDocuments,
    watchdog,
    runner,
    async close() {
      metrics.close();
      watchdog.close();
      panelUpdates.close();
      experimental.close();
      accounts.close();
      await runner.stop();
      registry.close();
    },
  };
}

function deviceNodes(registry: Registry): DeviceNode[] {
  return registry.transaction((db) =>
    all<Omit<DeviceNode, 'blocked'> & { blocked: number }>(
      db,
      `SELECT m.node_id AS id,n.name,m.engine_version,m.lifecycle,
         EXISTS(SELECT 1 FROM jobs j WHERE j.resource='node:'||m.node_id AND j.state='interrupted' AND j.holds_lock=1) AS blocked
       FROM managed_nodes m JOIN nodes n ON n.id=m.node_id
       WHERE m.lifecycle<>'deleted' ORDER BY m.node_id LIMIT 1001`,
    ).map((row) => ({ ...row, blocked: !!row.blocked })),
  );
}

/** Jobs on the device itself: L3, engines and node names. */
function deviceHandlers(registry: Registry, jobs: Jobs, engines: Engines, setup: Setup): Record<string, JobHandler> {
  const payload = (job: StoredJob) => JSON.parse(job.payload) as Record<string, string>;
  return {
    'system.prepare-l3': {
      uncertain: false,
      run: async () => setup.prepare(),
      reconcile: async () => (await setup.status()).ready,
    },
    'engine.install': {
      uncertain: false,
      run: async (job) =>
        engineStep(() =>
          engines.install(payload(job).version!, architecture(), (phase) =>
            jobs.update(job.id, 'running', phase, true),
          ),
        ),
      reconcile: async (job) => !!engines.verify(payload(job).version!),
    },
    'node.rename': {
      uncertain: false,
      run: async (job) => {
        const p = payload(job);
        registry.renameNode(p.node_id!, p.name!);
      },
      reconcile: async (job) =>
        registry.listNodes().some((node) => node.id === payload(job).node_id && node.name === payload(job).name),
    },
  };
}

/** An engine failure leaves the selected version as it was, so the job may report why it failed. */
async function engineStep(action: () => unknown): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (error instanceof EngineError) throw new JobFailure(error.code);
    throw error;
  }
}
