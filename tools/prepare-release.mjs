// Run on the build computer, from a clean committed checkout. No credentials
// or live state are included: only explicit build and installer paths.
// release/ is not tracked: tools/deploy.sh copies it to a device with installer/.
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
execFileSync('npm', ['run', 'package'], { stdio: 'inherit' });
mkdirSync('release', { recursive: true });
cpSync('artifacts/openflux-panel.tar.gz', 'release/openflux-panel.tar.gz');
writeFileSync('release/BUILD.json', execFileSync('tar', ['-xOzf', 'release/openflux-panel.tar.gz', 'BUILD.json']));
const files = [
  'release/openflux-panel.tar.gz',
  'release/BUILD.json',
  'installer/install-release.sh',
  'installer/install.sh',
  'installer/node-launcher',
  'installer/panel-ctl',
  'installer/l3-ctl',
  'installer/root-helper',
  'installer/max-browser',
  'installer/engine-builder',
  'installer/panel-update',
  'installer/panel-uninstall',
  'installer/panel-restore',
  'installer/units/openflux-panel.service',
  'installer/units/openflux-node@.service',
  'installer/units/openflux-panel-l3.service',
  'installer/units/openflux-panel-l3.timer',
  'installer/units/openflux-panel-helper.socket',
  'installer/units/openflux-panel-helper@.service',
  'installer/units/openflux-max-browser.socket',
  'installer/units/openflux-max-browser@.service',
  'installer/units/openflux-engine-builder.socket',
  'installer/units/openflux-engine-builder@.service',
];
writeFileSync(
  'release/SHA256SUMS',
  files.map((file) => `${createHash('sha256').update(readFileSync(file)).digest('hex')}  ${file}\n`).join(''),
);
execFileSync('installer/install-release.sh', ['--check'], { stdio: 'inherit' });
console.log('Prepared release/ for this commit. Install it with tools/deploy.sh USER@HOST [install options].');
