import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ApiError } from './errors.js';
import type { Registry } from './registry.js';
import { exists } from './sql.js';

const run = promisify(execFile);
const MAX_ARCHIVE = 64 * 1024 * 1024;
/** Paths under data/ that make up the panel's state. Engines, probes and old backups are rebuilt or not needed. */
const STATE = ['password.json', 'accounts', 'nodes', 'watchdog/state.json', 'panel-updates/state.json'];

/**
 * A .tar.gz of the panel's state: a consistent SQLite snapshot, the password hash,
 * accounts with their cookies, and nodes with keys and client profiles.
 * The archive holds secrets; the caller must confirm the password first.
 */
export async function createBackup(registry: Registry, revision: string, now = new Date()): Promise<Buffer> {
  const busy = registry.transaction((db) =>
    exists(db, "SELECT 1 FROM jobs WHERE state IN ('queued','running') LIMIT 1"),
  );
  // Files of a node or account are not copied mid-change.
  if (busy) throw new ApiError(409, 'jobs_running', 'Дождитесь завершения заданий и повторите');
  const data = registry.layout.data;
  const stage = mkdtempSync(join(data, '.backup-'));
  try {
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
        // Symlinks such as nodes/<id>/engine are stored as links; the probes directory is temporary.
        '--exclude=./watchdog/probes',
        `--directory=${stage}`,
        'backup.json',
        'panel.sqlite3',
        `--directory=${data}`,
        ...STATE.filter((path) => existsSync(join(data, path))),
      ],
      { encoding: 'buffer', maxBuffer: MAX_ARCHIVE, timeout: 60000 },
    );
    return stdout;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
