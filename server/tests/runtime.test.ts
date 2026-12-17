import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * installer/install-v2.sh names the Node.js and npm the device runs; everything else that names a
 * version must agree with it. A lockfile written by another npm is rejected by the device's `npm ci`.
 */
test('the repository names the Node.js and npm the installer ships', () => {
  const installer = readFileSync('installer/install-v2.sh', 'utf8');
  const node = installer.match(/^NODE_VERSION=(\d+)\.(\d+)\.(\d+)$/m);
  const npm = installer.match(/^NPM_VERSION=(\S+)$/m)?.[1];
  assert.ok(node && npm, 'install-v2.sh sets NODE_VERSION and NPM_VERSION');
  for (const arch of ['ARM64', 'X64']) assert.match(installer, new RegExp(`^NODE_SHA256_${arch}=[a-f0-9]{64}$`, 'm'));
  const [version, major] = [node[0].split('=')[1]!, node[1]!];
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
    engines: { node: string };
    packageManager: string;
    devDependencies: Record<string, string>;
  };
  assert.equal(readFileSync('.nvmrc', 'utf8').trim(), version, '.nvmrc');
  assert.equal(manifest.engines.node, `>=${version} <${Number(major) + 1}`, 'package.json engines');
  assert.equal(manifest.packageManager, `npm@${npm}`, 'package.json packageManager');
  assert.equal(manifest.devDependencies['@types/node']!.split('.')[0], major, '@types/node');
});
