import { setPassword } from './core/auth.js';
try {
  const [root] = process.argv.slice(2);
  if (!root || process.argv.length !== 3) throw new Error('Usage: password ROOT < stdin');
  if (process.stdin.isTTY)
    throw new Error('Read password using read -rs and pass through stdin; see installation guide');
  let value = '';
  for await (const chunk of process.stdin) {
    value += chunk;
    if (Buffer.byteLength(value) > 1025) throw new Error('Password too long');
  }
  await setPassword(root, value.replace(/\n$/, ''));
  console.log('Password configured; existing panel sessions revoked');
} catch {
  console.error('Password configuration failed; check arguments, input and file permissions');
  process.exitCode = 1;
}
