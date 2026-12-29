import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseOwn } from './json.js';
import { randomUUID } from 'node:crypto';
import type { JobRecord, JobState } from '../../shared/models.js';
import type { DatabaseSync } from 'node:sqlite';
import { Registry, rejectSymlinks } from './registry.js';
import { digest } from './auth.js';
import { ApiError } from './errors.js';
import { log } from './log.js';
import { all, exists, one } from './sql.js';
import type { EngineErrorCode } from '../../shared/engine-errors.js';
export interface StoredJob extends JobRecord {
  owner: string;
  resource: string;
  payload: string;
  holds_lock: number;
  request_key: string;
  request_hash: string;
}
export interface JobDefinition {
  kind: string;
  resource: string;
  payload: Record<string, string>;
}
export type JobSummary = Pick<
  StoredJob,
  'id' | 'kind' | 'state' | 'progress' | 'created_at' | 'updated_at' | 'resource'
>;
export const publicJob = (job: JobSummary): JobRecord => ({
  id: job.id,
  kind: job.kind,
  state: job.state,
  progress: job.progress,
  created_at: job.created_at,
  updated_at: job.updated_at,
  ...(/^node:[a-f0-9]{32}$/.test(job.resource) ? { node_id: job.resource.slice(5) } : {}),
  ...(/^account:(?:yandex|[a-f0-9]{32})$/.test(job.resource) ? { account_id: job.resource.slice(8) } : {}),
});
const DAY_MS = 86_400_000;
/** Completed jobs keep idempotency replay and the node journal for this long. */
export const JOB_RETENTION_MS = 30 * DAY_MS;
/** Successful jobs of system owners (watchdog probes and refreshes) are routine and expire sooner. */
export const ROUTINE_JOB_RETENTION_MS = DAY_MS;
/** Upper bound for stored jobs; the oldest completed ones are evicted to stay below it. */
export const MAX_STORED_JOBS = 5000;
/** User owners are session digests (hex); system owners such as the watchdog start with "@". */
const SYSTEM_OWNER_PATTERN = '@%';

export class Jobs {
  constructor(
    private registry: Registry,
    private now: () => number = Date.now,
    private updating = () => false,
  ) {}
  /**
   * Bound the table without ever touching unresolved jobs (holds_lock=1): they carry
   * resource locks and recovery state. Called inside the enqueue transaction.
   */
  private prune(db: DatabaseSync) {
    const cutoff = (age: number) => new Date(this.now() - age).toISOString();
    db.prepare('DELETE FROM jobs WHERE holds_lock=0 AND updated_at<?').run(cutoff(JOB_RETENTION_MS));
    db.prepare("DELETE FROM jobs WHERE holds_lock=0 AND state='succeeded' AND owner LIKE ? AND updated_at<?").run(
      SYSTEM_OWNER_PATTERN,
      cutoff(ROUTINE_JOB_RETENTION_MS),
    );
    const n = countJobs(db);
    const excess = n - (MAX_STORED_JOBS - 1);
    if (excess > 0) {
      db.prepare(
        'DELETE FROM jobs WHERE rowid IN (SELECT rowid FROM jobs WHERE holds_lock=0 ORDER BY updated_at, rowid LIMIT ?)',
      ).run(excess);
    }
    if (countJobs(db) >= MAX_STORED_JOBS)
      throw new ApiError(429, 'jobs_limit', 'Достигнут лимит незавершённых заданий');
  }
  replay(owner: string, key: string, request: string): StoredJob | undefined {
    return this.registry.transaction((db) => {
      const job = one<StoredJob>(db, 'SELECT * FROM jobs WHERE owner=? AND request_key=?', owner, key);
      if (job && job.request_hash !== digest(request))
        throw new ApiError(409, 'idempotency_conflict', 'Этот ключ уже использован для другого запроса');
      return job;
    });
  }
  enqueue(owner: string, key: string, request: string, create: (db: DatabaseSync) => JobDefinition): StoredJob {
    return this.registry.transaction((db) => {
      const previous = one<StoredJob>(db, 'SELECT * FROM jobs WHERE owner=? AND request_key=?', owner, key);
      if (previous) {
        if (previous.request_hash !== digest(request))
          throw new ApiError(409, 'idempotency_conflict', 'Этот ключ уже использован для другого запроса');
        return previous;
      }
      if (this.updating()) throw new ApiError(409, 'update_busy', 'Дождитесь завершения обновления панели');
      this.prune(db);
      const definition = create(db);
      if (
        definition.resource.startsWith('node:') &&
        exists(db, "SELECT 1 FROM jobs WHERE kind='engine.experimental' AND holds_lock=1 AND progress='replacing'")
      )
        throw new ApiError(409, 'engine_busy', 'Идёт замена экспериментального движка');
      if (resourceLocked(db, definition.resource))
        throw new ApiError(409, 'resource_busy', 'Для этого объекта уже есть незавершённое задание');
      const now = new Date(this.now()).toISOString(),
        id = randomUUID().replaceAll('-', '');
      db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
        id,
        owner,
        key,
        digest(request),
        definition.kind,
        definition.resource,
        JSON.stringify(definition.payload),
        'queued',
        'queued',
        1,
        now,
        now,
      );
      return one<StoredJob>(db, 'SELECT * FROM jobs WHERE id=?', id)!;
    });
  }
  get(owner: string, id: string): StoredJob {
    return this.registry.transaction((db) => {
      const job = one<StoredJob>(db, 'SELECT * FROM jobs WHERE id=? AND owner=?', id, owner);
      if (!job) throw new ApiError(404, 'job_not_found', 'Задание не найдено');
      return job;
    });
  }
  /**
   * Jobs of every login session, newest first; watchdog and other system jobs are left out.
   * The panel has one password, so sessions are the same person on different devices.
   * Only public fields are listed: results and retries stay with the session that submitted a job.
   */
  list(viewer: string, range: 'recent' | 'all' = 'recent'): JobRecord[] {
    const limit = range === 'recent' ? ' LIMIT 100' : '';
    return this.registry.transaction((db) => {
      const rows = all<JobSummary & { owner: string }>(
        db,
        'SELECT id,kind,state,progress,created_at,updated_at,resource,owner FROM jobs WHERE owner NOT LIKE ? ORDER BY created_at DESC,id DESC' +
          limit,
        SYSTEM_OWNER_PATTERN,
      );
      return rows.map(({ owner, ...job }) => ({
        ...publicJob(job),
        own: owner === viewer,
      }));
    });
  }
  pending(state: 'queued' | 'running'): StoredJob[] {
    return this.registry.transaction((db) =>
      all<StoredJob>(db, 'SELECT * FROM jobs WHERE state=? ORDER BY rowid', state),
    );
  }
  update(id: string, state: JobState, progress: string, hold = false) {
    const job = this.registry.transaction((db) =>
      one<Pick<StoredJob, 'payload' | 'resource'>>(
        db,
        'UPDATE jobs SET state=?,progress=?,holds_lock=?,updated_at=? WHERE id=? RETURNING resource,payload',
        state,
        progress,
        hold ? 1 : 0,
        new Date(this.now()).toISOString(),
        id,
      ),
    );
    // Never delete recovery state until the terminal result is durable.
    if (!hold && job?.resource.startsWith('node:')) {
      try {
        const { operation_id } = parseOwn<{ operation_id?: string }>(job.payload);
        if (operation_id && /^[a-f0-9]{32}$/.test(operation_id)) this.cleanupOperations(operation_id);
      } catch (error) {
        log.warn({ err: error, job: id }, 'Deferred operation cleanup');
      }
    }
  }
  cleanupOperations(completed?: string) {
    const directory = join(this.registry.layout.data, 'operations');
    rejectSymlinks(directory);
    const pending = this.registry.transaction((db) =>
      all<{ payload: string }>(db, "SELECT payload FROM jobs WHERE holds_lock=1 AND resource LIKE 'node:%'"),
    );
    const keep = new Set<string>();
    for (const { payload } of pending) {
      const { operation_id } = parseOwn<{ operation_id?: string }>(payload);
      if (operation_id) keep.add(operation_id + '.json');
    }
    const files = completed ? [completed + '.json'] : readdirSync(directory);
    for (const file of files) {
      if (!keep.has(file) && /^[a-f0-9]{32}\.json(?:\.partial-[a-f0-9]{32})?$/.test(file))
        rmSync(join(directory, file), { force: true });
    }
  }
}
export interface JobHandler {
  // Unknown external effects must keep the resource locked after failure/crash.
  uncertain: boolean;
  cancel?(job: StoredJob): Promise<void>;
  run(job: StoredJob): Promise<void>;
  reconcile(job: StoredJob): Promise<boolean | 'safe'>;
}
export class JobRunner {
  private compilation?: Promise<void>;
  private active: Promise<void> | undefined;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(
    private jobs: Jobs,
    private handlers: Record<string, JobHandler>,
    private ownerValid: (owner: string) => boolean,
  ) {}
  async recover() {
    for (const job of this.jobs.pending('running')) {
      const handler = this.handlers[job.kind];
      let completed: boolean | 'safe' = false;
      try {
        completed = (await handler?.reconcile(job)) ?? false;
      } catch (error) {
        log.warn({ err: error, job: job.id, kind: job.kind }, 'job reconciliation failed; result unknown');
      }
      this.jobs.update(
        job.id,
        completed === true ? 'succeeded' : 'interrupted',
        completed === true ? 'reconciled' : 'result_unknown',
        completed === true || completed === 'safe' ? false : (handler?.uncertain ?? true),
      );
    }
  }
  wake() {
    if (this.stopped || this.active) return;
    clearTimeout(this.timer);
    this.active = this.drain()
      .catch(() => {
        /* DB unavailable: leave running state for reconciliation. */
      })
      .finally(() => {
        this.active = undefined;
        if (!this.stopped) {
          this.timer = setTimeout(() => this.wake(), 1000);
          this.timer.unref();
        }
      });
  }
  private async drain() {
    for (const job of this.jobs.pending('queued')) {
      if (this.stopped) return;
      const handler = this.handlers[job.kind];
      if (!this.ownerValid(job.owner) || !handler) {
        try {
          await handler?.cancel?.(job);
          this.jobs.update(job.id, 'interrupted', !handler ? 'unsupported_operation' : 'session_expired');
        } catch {
          this.jobs.update(job.id, 'interrupted', 'result_unknown', true);
        }
        continue;
      }
      this.jobs.update(job.id, 'running', 'working', true);
      // A local Go build can take minutes. Keep servicing the queue until its short replacement phase.
      if (job.kind === 'engine.experimental') {
        this.compilation = this.execute(job, handler).catch((error) =>
          log.warn({ err: error }, 'Build job interrupted'),
        );
      } else await this.execute(job, handler);
    }
  }
  private async execute(job: StoredJob, handler: JobHandler) {
    try {
      await handler.run(job);
      this.jobs.update(job.id, 'succeeded', 'complete');
    } catch (error) {
      const safe = error instanceof JobFailure;
      // Raw error text never reaches the database or the client, only the local journal.
      log.warn({ err: error, job: job.id, kind: job.kind, resource: job.resource }, 'job failed');
      this.jobs.update(
        job.id,
        !safe && handler.uncertain ? 'interrupted' : 'failed',
        safe ? error.progress : handler.uncertain ? 'result_unknown' : 'operation_failed',
        !safe && handler.uncertain,
      );
    }
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.active;
    await this.compilation;
  }
}

// A handler uses this only after proving that side effects were reverted or safely stopped.
export class JobFailure extends Error {
  constructor(
    readonly progress:
      | 'start_failed'
      | 'update_reverted'
      | 'external_edit'
      | 'service_unstable'
      | 'node_operation_failed'
      | 'account_operation_failed'
      | 'resource_preflight_failed'
      | EngineErrorCode,
  ) {
    super(progress);
  }
}

/** Whether a job holds the lock of a resource (`node:<id>`, `account:<id>`, `engine`, ...). */
export function resourceLocked(db: DatabaseSync, resource: string) {
  return exists(db, 'SELECT 1 FROM jobs WHERE resource=? AND holds_lock=1', resource);
}
function countJobs(db: DatabaseSync) {
  return one<{ n: number }>(db, 'SELECT count(*) AS n FROM jobs')!.n;
}
