import { mkdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { MaxCredentials, NodeSettings } from '../../shared/models.js';
import { Registry, rejectSymlinks } from './registry.js';
import { architecture } from './engine.js';
import { ApiError } from './errors.js';
import { maxCredentials } from './adapters.js';
import type { StoredJob } from './jobs.js';
import { atomicWrite, currentRevision, privateRead, verifyRevision } from './node-files.js';
import { one } from './sql.js';
import { parseOwn } from './json.js';

/** A managed node as stored in `managed_nodes`. */
export interface Row {
  node_id: string;
  engine_version: string;
  mode: 'l3' | 'l4';
  lifecycle: 'preparing' | 'ready' | 'error' | 'deleted';
  revision: string | null;
  resource_hash: string;
  last_error: string | null;
}
/** A node job in progress, saved to `data/operations/<id>.json` so it can be finished or reverted after a crash. */
export interface Operation {
  id: string;
  node_id: string;
  kind: string;
  phase: 'queued' | 'working' | 'complete' | 'reverted';
  previous: Row;
  wasRunning?: boolean;
  start?: boolean;
  revision?: string;
  settings?: NodeSettings;
  key?: string;
  cookies?: string;
  max?: MaxCredentials;
  targetEngine?: string;
  previousEngineHistory?: string;
  wasEnabled?: boolean;
  runtimeSaved?: boolean;
  runtimeCookies?: string;
  mailruSeed?: string;
}

export const failure = (code: string, message: string, status = 409) => new ApiError(status, code, message);

/**
 * Where a managed node lives: its row, its published revisions of settings and keys,
 * the operation records of its jobs and the claims on links and server accounts.
 */
export class NodeStore {
  readonly operations: string;
  constructor(readonly registry: Registry) {
    this.operations = join(registry.layout.data, 'operations');
    rejectSymlinks(this.operations);
    mkdirSync(this.operations, { recursive: true, mode: 0o700 });
  }
  directory(id: string) {
    return this.registry.layout.nodeDirectory(id);
  }
  row(id: string): Row {
    this.directory(id);
    return this.registry.transaction((db) => {
      const row = one<Row>(db, 'SELECT * FROM managed_nodes WHERE node_id=?', id);
      if (!row) throw failure('not_managed', 'Эта запись ещё не перенесена в управляемые экземпляры', 404);
      return row;
    });
  }
  opPath(id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw Error('Invalid operation');
    return join(this.operations, id + '.json');
  }
  /** A file of the node's committed revision: settings.json, channel.key, max.json, ... */
  revisionPath(row: Pick<Row, 'node_id' | 'revision'>, file: string) {
    if (!row.revision) throw failure('external_edit', 'У ноды нет опубликованной ревизии');
    return join(this.directory(row.node_id), 'revisions', row.revision, file);
  }
  readOperation(id: string): Operation {
    return JSON.parse(privateRead(this.opPath(id), 512 * 1024).toString()) as Operation;
  }
  saveOperation(op: Operation) {
    atomicWrite(this.opPath(op.id), JSON.stringify(op));
  }
  loadOperation(job: StoredJob): Operation {
    const ref = parseOwn<{ node_id: string; operation_id: string }>(job.payload);
    const op = this.readOperation(ref.operation_id);
    if (op.node_id !== ref.node_id || op.id !== ref.operation_id || op.kind !== job.kind)
      throw Error('Operation mismatch');
    this.directory(op.node_id);
    return op;
  }
  /** Fails unless the node's files are exactly the revision the panel published, with its engine. */
  clean(row: Row) {
    const directory = this.directory(row.node_id);
    if (!row.revision || currentRevision(directory) !== row.revision)
      throw failure('external_edit', 'Конфигурация изменена вне панели');
    try {
      verifyRevision(directory, row.revision);
      if (readlinkSync(join(directory, 'engine')) !== this.enginePath(row.engine_version)) throw Error();
    } catch {
      throw failure('external_edit', 'Конфигурация изменена вне панели');
    }
  }
  enginePath(version: string) {
    return join(this.registry.layout.root, 'runtime/engines', version, architecture(), 'openflux');
  }
  /** Settings of the committed revision, after checking it was not edited outside the panel. */
  readSettings(row: Row): NodeSettings {
    this.clean(row);
    return parseOwn<NodeSettings>(privateRead(this.revisionPath(row, 'settings.json')).toString());
  }
  /** Reserves a link or server account for one node; fails if another node holds it. */
  claim(db: DatabaseSync, hash: string, id: string) {
    const found = one<{ node_id: string }>(db, 'SELECT node_id FROM node_resources WHERE resource_hash=?', hash);
    if (found && found.node_id !== id)
      throw failure('resource_in_use', 'Эта ссылка или серверный аккаунт уже используется другой нодой');
    db.prepare('INSERT OR IGNORE INTO node_resources VALUES (?,?)').run(hash, id);
  }
  readMax(row: Row): MaxCredentials {
    return maxCredentials(parseOwn<MaxCredentials>(privateRead(this.revisionPath(row, 'max.json')).toString()));
  }
  previousEngine(id: string): string | undefined {
    return this.registry.transaction(
      (db) => one<{ previous: string }>(db, 'SELECT previous FROM node_engine_history WHERE node_id=?', id)?.previous,
    );
  }
  setError(id: string, code: string | null) {
    this.registry.transaction((db) =>
      db.prepare('UPDATE managed_nodes SET last_error=? WHERE node_id=?').run(code, id),
    );
  }
  channelKey(row: Row) {
    return privateRead(this.revisionPath(row, 'channel.key')).toString().trim();
  }
}
