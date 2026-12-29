import { constants, closeSync, chmodSync, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { AccountProvider, AccountRecord, NodeRecord } from '../../shared/models.js';
import { all, exists, one } from './sql.js';

export class RegistryError extends Error {}
export const SCHEMA_VERSION = 10;
export const LEGACY_YANDEX_ACCOUNT_ID = 'yandex';

// Trusted installation roots only. This is not a privileged path authorization helper.
export function rejectSymlinks(path: string): void {
  let current = resolve(path);
  while (true) {
    try {
      if (lstatSync(current).isSymbolicLink()) throw new RegistryError('Symlinks are not allowed in state paths');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (current === parse(current).root) break;
    current = dirname(current);
  }
}

export class Layout {
  readonly root: string;
  readonly data: string;
  readonly database: string;
  readonly nodes: string;
  readonly accounts: string;
  readonly backups: string;
  constructor(installation: string) {
    this.root = resolve(installation);
    this.data = join(this.root, 'data');
    this.database = join(this.data, 'panel.sqlite3');
    this.nodes = join(this.data, 'nodes');
    this.accounts = join(this.data, 'accounts');
    this.backups = join(this.data, 'backups');
  }
  initialize(): void {
    for (const directory of [this.root, this.data, this.nodes, this.accounts, this.backups]) {
      rejectSymlinks(directory);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (directory !== this.root) chmodSync(directory, 0o700);
    }
  }
  nodeDirectory(id: string): string {
    if (!/^[0-9a-f]{32}$/.test(id) || id.length !== 32) throw new RegistryError('Invalid node ID');
    const path = join(this.nodes, id);
    rejectSymlinks(path);
    return path;
  }
  accountDirectory(id: string): string {
    if (id !== LEGACY_YANDEX_ACCOUNT_ID && !(id.length === 32 && /^[0-9a-f]{32}$/.test(id))) {
      throw new RegistryError('Invalid account ID');
    }
    const path = join(this.accounts, id);
    rejectSymlinks(path);
    return path;
  }
}

function validateName(value: string): string {
  if (typeof value !== 'string' || !value.trim() || [...value].length > 120 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new RegistryError('Name must contain 1–120 printable characters');
  }
  return value.trim();
}

export class Registry {
  readonly layout: Layout;
  private readonly db: DatabaseSync;
  constructor(installation: string) {
    this.layout = new Layout(installation);
    this.layout.initialize();
    rejectSymlinks(this.layout.database);
    closeSync(openSync(this.layout.database, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
    chmodSync(this.layout.database, 0o600);
    this.db = new DatabaseSync(this.layout.database);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
      this.transaction((db) => {
        const version = one<{ user_version: number }>(db, 'PRAGMA user_version')!.user_version;
        if (version > SCHEMA_VERSION) throw new RegistryError('Database schema is newer than this panel');
        if (version === 0) {
          if (exists(db, "SELECT 1 FROM sqlite_master WHERE type='table'"))
            throw new RegistryError('Unrecognized database');
          // Same schema as the initial Python prototype, preserving all IDs and data.
          db.exec(`CREATE TABLE nodes (
            id TEXT PRIMARY KEY CHECK(length(id) = 32),
            name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
            transport TEXT NOT NULL,
            desired_state TEXT NOT NULL DEFAULT 'stopped' CHECK(desired_state IN ('stopped', 'running')),
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          ); CREATE INDEX nodes_transport ON nodes(transport); PRAGMA user_version=1;`);
        }
        if (version < 2) {
          db.exec(`CREATE TABLE import_batches (
            id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE,
            fingerprint TEXT NOT NULL, manifest_sha256 TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          CREATE TABLE imported_nodes (
            node_id TEXT PRIMARY KEY REFERENCES nodes(id),
            batch_id TEXT NOT NULL REFERENCES import_batches(id),
            legacy_name TEXT NOT NULL,
            legacy_active TEXT NOT NULL,
            legacy_enabled TEXT NOT NULL,
            requires_review INTEGER NOT NULL CHECK(requires_review IN (0,1)),
            UNIQUE(batch_id, legacy_name)
          ); PRAGMA user_version=2;`);
        }
        if (version < 3) {
          db.exec(`CREATE TABLE engine_selection (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            current TEXT, previous TEXT
          ); INSERT INTO engine_selection VALUES (1,NULL,NULL); PRAGMA user_version=3;`);
        }
        if (version < 4) {
          db.exec(`CREATE TABLE panel_sessions (
            digest TEXT PRIMARY KEY, credential TEXT NOT NULL, expires INTEGER NOT NULL
          );
          CREATE TABLE login_limits (bucket TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires INTEGER NOT NULL);
          CREATE TABLE jobs (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
            kind TEXT NOT NULL, resource TEXT NOT NULL, payload TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('queued','running','succeeded','failed','interrupted')),
            progress TEXT NOT NULL, holds_lock INTEGER NOT NULL DEFAULT 1 CHECK(holds_lock IN (0,1)),
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            UNIQUE(owner,request_key)
          );
          CREATE UNIQUE INDEX jobs_resource_lock ON jobs(resource) WHERE holds_lock=1;
          CREATE INDEX jobs_owner ON jobs(owner,created_at);
          PRAGMA user_version=4;`);
        }
        if (version < 5) {
          db.exec(`CREATE TABLE managed_nodes (
            node_id TEXT PRIMARY KEY REFERENCES nodes(id),
            engine_version TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('l3','l4')),
            lifecycle TEXT NOT NULL CHECK(lifecycle IN ('preparing','ready','error','deleted')),
            revision TEXT, resource_hash TEXT NOT NULL, last_error TEXT
          );
          CREATE UNIQUE INDEX managed_resource ON managed_nodes(resource_hash) WHERE lifecycle<>'deleted';
          CREATE TABLE node_resources (resource_hash TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id));
          PRAGMA user_version=5;`);
        }
        if (version < 6)
          db.exec(`CREATE TABLE node_engine_history (
          node_id TEXT PRIMARY KEY REFERENCES nodes(id), previous TEXT NOT NULL
        ); PRAGMA user_version=6;`);
        if (version < 9) {
          if (version >= 7) db.exec('ALTER TABLE accounts RENAME TO previous_accounts');
          db.exec(`CREATE TABLE accounts (
            id TEXT PRIMARY KEY NOT NULL CHECK (
              (id='yandex' AND provider='yandex') OR
              (length(id)=32 AND id NOT GLOB '*[^0-9a-f]*')
            ),
            provider TEXT NOT NULL CHECK(provider IN ('yandex','max','mailru','cups')),
            name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120)
          );`);
          // Existing revisions, launcher and interrupted jobs reference this ID and directory.
          if (version >= 7) {
            db.exec(
              'INSERT INTO accounts SELECT id,provider,name FROM previous_accounts; DROP TABLE previous_accounts',
            );
          } else
            db.prepare('INSERT INTO accounts(id,provider,name) VALUES (?,?,?)').run(
              LEGACY_YANDEX_ACCOUNT_ID,
              'yandex',
              'Основной Яндекс',
            );
          db.exec('PRAGMA user_version=9');
        }
        if (version < 10)
          // The Python panel and moving its nodes in are gone: records that were imported but
          // never taken over by the panel have no service, files or revision to keep.
          db.exec(`DELETE FROM node_resources WHERE node_id NOT IN (SELECT node_id FROM managed_nodes);
          DELETE FROM node_engine_history WHERE node_id NOT IN (SELECT node_id FROM managed_nodes);
          DROP TABLE IF EXISTS imported_nodes; DROP TABLE IF EXISTS import_batches;
          DELETE FROM nodes WHERE id NOT IN (SELECT node_id FROM managed_nodes);
          PRAGMA user_version=10;`);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  transaction<T>(action: (db: DatabaseSync) => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action(this.db);
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        throw new RegistryError('Transactions must be synchronous');
      }
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  getAccount(id: string): AccountRecord | undefined {
    return one<AccountRecord>(this.db, 'SELECT id,provider,name FROM accounts WHERE id=?', id);
  }
  listAccounts(): AccountRecord[] {
    return all<AccountRecord>(this.db, 'SELECT id,provider,name FROM accounts ORDER BY name,id');
  }
  createAccount(provider: AccountProvider, name: string): AccountRecord {
    const account = { id: randomUUID().replaceAll('-', ''), provider, name: validateName(name) };
    this.transaction((db) =>
      db
        .prepare('INSERT INTO accounts(id,provider,name) VALUES (?,?,?)')
        .run(account.id, account.provider, account.name),
    );
    return account;
  }
  renameAccount(id: string, name: string): void {
    const normalized = validateName(name);
    this.transaction((db) => {
      const result = db.prepare('UPDATE accounts SET name=? WHERE id=?').run(normalized, id);
      if (result.changes !== 1) throw new RegistryError('Unknown account');
    });
  }
  createNode(name: string, transport: string): string {
    const normalized = validateName(name);
    if (typeof transport !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(transport) || transport.includes('\n')) {
      throw new RegistryError('Invalid transport identifier');
    }
    const id = randomUUID().replaceAll('-', '');
    this.transaction((db) =>
      db.prepare('INSERT INTO nodes(id,name,transport) VALUES (?,?,?)').run(id, normalized, transport),
    );
    return id;
  }
  listNodes(): NodeRecord[] {
    return all<NodeRecord>(this.db, 'SELECT * FROM nodes ORDER BY created_at,id');
  }
  renameNode(id: string, name: string): void {
    this.layout.nodeDirectory(id);
    const normalized = validateName(name);
    this.transaction((db) => {
      const result = db
        .prepare("UPDATE nodes SET name=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
        .run(normalized, id);
      if (result.changes !== 1) throw new RegistryError('Unknown node');
    });
  }
  async backup(destination: string): Promise<void> {
    rejectSymlinks(destination);
    closeSync(openSync(destination, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
    try {
      // A synchronous SQLite snapshot keeps the worker from processing another mutation
      // between the database and the file capture. VACUUM INTO also includes WAL pages.
      this.db.prepare('VACUUM INTO ?').run(destination);
    } catch (error) {
      unlinkSync(destination);
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }
}
