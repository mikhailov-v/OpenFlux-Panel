import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { rejectSymlinks } from './registry.js';
import { parseOwn } from './json.js';

/** Who holds the panel lock: written by the process that acquired it. */
interface Owner {
  pid: number;
  nonce: string;
}
export function acquirePanelLock(root: string): () => void {
  rejectSymlinks(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const gate = join(root, '.panel-gate'),
    lock = join(root, '.panel-lock'),
    nonce = randomUUID();
  mkdirSync(gate, { mode: 0o700 });
  try {
    rejectSymlinks(lock);
    if (existsSync(lock)) {
      const { pid } = parseOwn<Owner>(readFileSync(join(lock, 'owner.json'), 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid panel lock; inspect manually');
      try {
        process.kill(pid, 0);
        throw new Error('Panel already running');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      }
      rmSync(lock, { recursive: true });
    }
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, nonce }), { mode: 0o600, flag: 'wx' });
  } finally {
    rmSync(gate, { recursive: true });
  }
  return () => {
    if (parseOwn<Owner>(readFileSync(join(lock, 'owner.json'), 'utf8')).nonce === nonce)
      rmSync(lock, { recursive: true });
  };
}
