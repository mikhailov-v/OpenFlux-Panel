import { Engines, EngineError } from './core/engine.js';
try {
  const [command, root, version] = process.argv.slice(2);
  if (!root || process.argv.length > 5)
    throw new EngineError('invalid_version', 'Usage: engine install ROOT VERSION | engine list|recover ROOT');
  const engines = new Engines(root);
  if (command === 'install' && version) console.log(JSON.stringify(await engines.install(version), null, 2));
  else if (command === 'list' && !version) console.log(JSON.stringify({ installed: engines.list() }, null, 2));
  else if (command === 'recover' && !version) {
    engines.recover();
    console.log('Engine lock recovered');
  } else throw new EngineError('invalid_version', 'Invalid engine command');
} catch (error) {
  console.error(error instanceof EngineError ? error.message : 'Engine operation failed');
  process.exitCode = 1;
}
