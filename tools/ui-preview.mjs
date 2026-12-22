import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setPassword } from '../dist/server/core/auth.js';
import { buildApp } from '../dist/server/app.js';
const root = mkdtempSync(join(tmpdir(), 'openflux-ui-'));
await setPassword(root, 'ui-test-password');
// The tests mock every update answer; the preview never asks for a newer panel version.
mkdirSync(join(root, 'data/panel-updates'), { recursive: true, mode: 0o700 });
writeFileSync(
  join(root, 'data/panel-updates/state.json'),
  JSON.stringify({ enabled: false, attempted_at: 0, checked_at: 0, latest: null }),
  { mode: 0o600 },
);
const app = await buildApp({ installation: root, staticRoot: resolve('dist/web') });
await app.listen({ host: '127.0.0.1', port: 18083 });
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    process.exit(0);
  });
