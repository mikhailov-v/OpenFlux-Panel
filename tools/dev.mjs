// The panel for development: http://127.0.0.1:18080, this computer only.
//
//   npm run dev
//
// The interface comes from Vite, so a change in web/ shows up in the open page at once. A change
// in server/ or shared/ is compiled and restarts the server. The state (password, database,
// engines) is kept between runs in ~/.local/share/openflux-panel-dev; delete it to start afresh.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createServer as createListener } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from 'vite';

const PORT = 18080;
const API_PORT = 18081;
const PASSWORD = 'openflux-dev';
const repository = resolve(import.meta.dirname, '..');
const state = process.env.PANEL_STATE_ROOT ?? join(homedir(), '.local/share/openflux-panel-dev');

/** Whether nothing listens on the port of this computer yet. */
function available(port) {
  return new Promise((done) => {
    const probe = createListener();
    probe.once('error', () => done(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)));
  });
}
for (const port of [PORT, API_PORT])
  if (!(await available(port))) {
    console.error(
      `Порт ${port} занят. Скорее всего, панель уже запущена: откройте http://127.0.0.1:${PORT}\n` +
        'Если это служба, остановить её можно так: systemctl --user stop openflux-panel-dev',
    );
    process.exit(1);
  }

const children = [];
let vite,
  stopping = false;
async function stop(code) {
  if (stopping) return;
  stopping = true;
  await vite?.close();
  await Promise.all(
    children.map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      return new Promise((done) => {
        child.once('exit', done);
        child.kill('SIGTERM');
      });
    }),
  );
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void stop(0));

// A failed start must not leave the compiler and the server running on their own.
for (const event of ['uncaughtException', 'unhandledRejection'])
  process.once(event, (error) => {
    console.error(error);
    void stop(1);
  });

function start(args, options) {
  const child = spawn(process.execPath, args, { cwd: repository, ...options });
  children.push(child);
  // Neither the compiler nor the server's watcher ends by itself.
  child.once('exit', () => void stop(1));
  return child;
}

const compiler = start(['node_modules/typescript/bin/tsc', '--watch', '--preserveWatchOutput'], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
// The server starts from compiled files: wait for the first pass, then only repeat the messages.
await new Promise((compiled) => {
  createInterface({ input: compiler.stdout }).on('line', (line) => {
    if (line) console.log(line);
    if (line.includes('Watching for file changes')) compiled();
  });
});

if (!existsSync(join(state, 'data/password.json'))) {
  const { setPassword } = await import('../dist/server/core/auth.js');
  mkdirSync(join(state, 'data'), { recursive: true, mode: 0o700 });
  await setPassword(state, PASSWORD);
  console.log(`Новая панель для разработки: ${state}, пароль ${PASSWORD}`);
}

start(['--watch-path=dist/server', '--watch-path=dist/shared', '--watch-preserve-output', 'dist/server/main.js'], {
  stdio: ['ignore', 'inherit', 'inherit'],
  env: { ...process.env, PANEL_STATE_ROOT: state, PANEL_HOST: '127.0.0.1', PANEL_PORT: String(API_PORT) },
});

vite = await createServer({
  configFile: join(repository, 'vite.config.ts'),
  root: join(repository, 'web'),
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: PORT,
    strictPort: true,
    // The server compares Origin with Host: Host passes through unchanged.
    proxy: { '/api': { target: `http://127.0.0.1:${API_PORT}`, changeOrigin: false } },
  },
});
await vite.listen();
console.log(`Панель: http://127.0.0.1:${PORT}`);
