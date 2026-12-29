import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listener } from './core/listener.js';
import { buildApp } from './app.js';
import { log } from './core/log.js';

const { host, port, origin } = listener(process.env);
// Require an explicit isolated root; never adopt or mutate the production installation by default.
if (!process.env.PANEL_STATE_ROOT) throw new Error('PANEL_STATE_ROOT must point to an isolated installation');
const app = await buildApp({
  installation: resolve(process.env.PANEL_STATE_ROOT),
  onBackendFailure: () => {
    log.fatal('Panel storage worker failed; restarting is required');
    process.exit(1);
  },
  origin,
  staticRoot: resolve(dirname(fileURLToPath(import.meta.url)), '../web'),
});
await app.listen({ host, port });
log.info({ address: origin ?? `http://${host}:${port}` }, 'panel started');
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
