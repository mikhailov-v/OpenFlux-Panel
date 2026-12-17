import { execFileSync } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
// The Node.js the installer ships; the build and its lockfile must come from the same one.
const node = readFileSync('installer/install-v2.sh', 'utf8').match(/^NODE_VERSION=(\d+)\.\d+\.\d+$/m)?.[1];
if (!node) throw new Error('installer/install-v2.sh has no NODE_VERSION');
if (process.versions.node.split('.')[0] !== node)
  throw new Error(`Build with Node.js ${node}, the version the installer ships (nvm use); this is ${process.version}`);
// Reject tracked edits: BUILD.json must identify the sources actually built.
execFileSync('git', ['diff', '--exit-code', 'HEAD', '--'], { stdio: 'pipe' });
const untracked = execFileSync(
  'git',
  ['ls-files', '--others', '--exclude-standard', '--', 'server', 'shared', 'web', 'installer', 'tools', 'docs/guide'],
  { encoding: 'utf8' },
).trim();
if (untracked) throw new Error('Commit build sources before packaging: ' + untracked);
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const timestamp = execFileSync('git', ['show', '-s', '--format=%ct', 'HEAD'], { encoding: 'utf8' }).trim();
rmSync('dist', { recursive: true, force: true });
execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });
const output = resolve(process.argv[2] || 'artifacts/openflux-panel.tar.gz');
const stage = mkdtempSync(join(tmpdir(), 'openflux-package-'));
try {
  cpSync('dist', join(stage, 'dist'), { recursive: true });
  rmSync(join(stage, 'dist/server/tests'), { recursive: true, force: true });
  for (const file of ['package.json', 'package-lock.json']) cpSync(file, join(stage, file));
  writeFileSync(join(stage, 'BUILD.json'), JSON.stringify({ format: 1, revision, node_major: Number(node) }));
  mkdirSync(resolve(output, '..'), { recursive: true });
  execFileSync('tar', [
    '--sort=name',
    `--mtime=@${timestamp}`,
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '-czf',
    output,
    '-C',
    stage,
    'dist',
    'package.json',
    'package-lock.json',
    'BUILD.json',
  ]);
  const hash = createHash('sha256').update(readFileSync(output)).digest('hex');
  writeFileSync(output + '.sha256', hash + '\n');
  console.log(JSON.stringify({ artifact: output, sha256: hash }));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
