import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { ApiError } from './errors.js';
import type { Registry } from './registry.js';
import { all, exists } from './sql.js';
import { currentRevision, verifyRevision } from './node-files.js';
import { Auth } from './auth.js';
import { architecture } from './engine.js';
import type { Row } from './node-store.js';

const run = promisify(execFile);
const MAX_ARCHIVE = 64 * 1024 * 1024;
/** Paths under data/ that make up the panel's state. Engines, probes and old backups are rebuilt or not needed. */
const STATE = ['password.json', 'accounts', 'nodes', 'watchdog/state.json', 'panel-updates/state.json'];

/**
 * A .tar.gz of the panel's state: a consistent SQLite snapshot, the password hash,
 * accounts with their cookies, and nodes with keys and client profiles.
 * The archive holds secrets; the caller must confirm the password first.
 */
export async function createBackup(
  registry: Registry,
  revision: string,
  now = new Date(),
  owner?: string,
): Promise<Buffer> {
  const data = registry.layout.data;
  const stage = mkdtempSync(join(data, '.backup-'));
  try {
    // All panel state writes run on this worker. Do not yield between checking locks,
    // copying immutable revisions and capturing SQLite. Only compression runs asynchronously.
    const paths = registry.transaction((db) => {
      if (exists(db, "SELECT 1 FROM jobs WHERE state IN ('queued','running') LIMIT 1"))
        throw new ApiError(409, 'jobs_running', 'Дождитесь завершения заданий и повторите');
      if (exists(db, 'SELECT 1 FROM jobs WHERE holds_lock=1 LIMIT 1'))
        throw new ApiError(
          409,
          'backup_blocked',
          'Есть прерванные задания с блокировкой. Восстановите управление перед созданием копии.',
        );
      const paths = STATE.filter((path) => existsSync(join(data, path)));
      for (const path of paths) {
        mkdirSync(dirname(join(stage, path)), { recursive: true, mode: 0o700 });
        cpSync(join(data, path), join(stage, path), {
          recursive: true,
          verbatimSymlinks: true,
          filter: (source) => {
            // The engine owns transient files beside current and revisions, including its cookie cache.
            const file = relative(data, source);
            return !/^nodes\/[^/]+\/[^/]+$/.test(file) || /\/(?:current|engine|revisions)$/.test(file);
          },
        });
      }
      for (const row of all<Row>(db, 'SELECT * FROM managed_nodes WHERE revision IS NOT NULL')) {
        const dir = join(stage, 'nodes', row.node_id);
        try {
          if (
            currentRevision(dir) !== row.revision ||
            readlinkSync(join(dir, 'engine')) !==
              join(registry.layout.root, 'runtime/engines', row.engine_version, architecture(), 'openflux')
          )
            throw Error();
          verifyRevision(dir, row.revision);
        } catch {
          throw new ApiError(409, 'backup_invalid', 'Не удалось проверить файлы ноды ' + row.node_id);
        }
      }
      return paths;
    });
    if (owner && !new Auth(registry).validOwner(owner)) throw new ApiError(401, 'login_required', 'Нужно войти');
    await registry.backup(join(stage, 'panel.sqlite3'));
    writeFileSync(
      join(stage, 'backup.json'),
      JSON.stringify({ format: 1, created_at: now.toISOString(), revision }) + '\n',
      { mode: 0o600 },
    );
    const { stdout } = await run(
      'tar',
      [
        '--create',
        '--gzip',
        '--file=-',
        '--numeric-owner',
        '--owner=0',
        '--group=0',
        `--directory=${stage}`,
        'backup.json',
        'panel.sqlite3',
        ...paths,
      ],
      { encoding: 'buffer', maxBuffer: MAX_ARCHIVE, timeout: 60000 },
    );
    return stdout;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
