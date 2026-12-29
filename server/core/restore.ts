import { existsSync, readlinkSync, symlinkSync, unlinkSync, readdirSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Auth } from './auth.js';
import { architecture, Engines, EngineError } from './engine.js';
import { currentRevision, privateRead, verifyRevision } from './node-files.js';
import type { Row } from './node-store.js';
import { Registry, SCHEMA_VERSION, rejectSymlinks } from './registry.js';
import { all, exists, one } from './sql.js';
import type { NodeSettings } from '../../shared/models.js';
import { parseOwn } from './json.js';

/** Only the extracted, private staging tree may be migrated or changed. */
export function prepareRestore(stage: string, target: string, engines = new Engines(target)) {
  const database = join(stage, 'data/panel.sqlite3');
  rejectSymlinks(database);
  if (resolve(stage) === resolve(target)) throw Error('Expected a separate staging directory');
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const version = one<{ user_version: number }>(db, 'PRAGMA user_version')!.user_version;
    if (
      version < 1 ||
      version > SCHEMA_VERSION ||
      one<{ integrity_check: string }>(db, 'PRAGMA integrity_check')?.integrity_check !== 'ok'
    )
      throw Error('Invalid SQLite database or unsupported panel version');
  } finally {
    db.close();
  }
  const registry = new Registry(stage);
  try {
    if (!new Auth(registry).configured()) throw Error('Missing password');
    const rows = registry.transaction((db) => {
      if (exists(db, 'PRAGMA foreign_key_check')) throw Error('Broken database references');
      if (exists(db, "SELECT 1 FROM jobs WHERE holds_lock=1 OR state IN ('queued','running')"))
        throw Error('Archive contains unresolved operations');
      return all<Row & { transport: string }>(
        db,
        'SELECT m.*,n.transport FROM managed_nodes m JOIN nodes n ON n.id=m.node_id',
      );
    });
    const accounts = new Map(registry.listAccounts().map((a) => [a.id, a.provider]));
    const ids = new Set(rows.map((row) => row.node_id));
    if (readdirSync(registry.layout.nodes).some((id) => !ids.has(id))) throw Error('Unregistered node directory');
    const verified = new Set<string>(),
      missing = new Set<string>();
    for (const row of rows) {
      const dir = registry.layout.nodeDirectory(row.node_id);
      if (!row.revision && ['error', 'deleted'].includes(row.lifecycle) && !existsSync(join(dir, 'current'))) continue;
      if (!row.revision || currentRevision(dir) !== row.revision) throw Error('Revision mismatch for ' + row.node_id);
      verifyRevision(dir, row.revision);
      const rev = join(dir, 'revisions', row.revision);
      const settings = parseOwn<NodeSettings>(privateRead(join(rev, 'settings.json')).toString());
      if (settings.mode !== row.mode || settings.transport !== row.transport) throw Error('Node settings mismatch');
      for (const id of [settings.account_id, settings.max_accounts?.server, settings.max_accounts?.client])
        if (id && !accounts.has(id)) throw Error('Missing account for ' + row.node_id);
      const link = join(dir, 'engine'),
        original = readlinkSync(link);
      const source =
        /^\/[a-zA-Z0-9_./-]+\/runtime\/engines\/(v\d+\.\d+\.\d+|dev-[a-f0-9]{12})\/(?:arm64|amd64)\/openflux$/.exec(
          original,
        );
      const version = row.engine_version;
      if (normalize(original) !== original || source?.[1] !== version)
        throw Error('Invalid engine link for ' + row.node_id);
      if (!verified.has(version)) {
        try {
          engines.verify(version);
        } catch (error) {
          if (!(error instanceof EngineError) || error.code !== 'engine_missing') throw error;
          missing.add(version);
        }
        verified.add(version);
      }
      unlinkSync(link);
      symlinkSync(join(target, 'runtime/engines', version, architecture(), 'openflux'), link);
    }
    registry.transaction((db) =>
      db.exec("DELETE FROM panel_sessions; DELETE FROM login_limits; UPDATE nodes SET desired_state='stopped';"),
    );
    return { nodes: rows.length, accounts: accounts.size, missing: [...missing] };
  } finally {
    registry.close();
  }
}
