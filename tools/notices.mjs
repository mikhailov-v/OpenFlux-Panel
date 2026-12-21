// Vite reports the modules that survived bundling, including transitive dependencies.
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
const read = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trim();
const manifest = 'dist/web/component-licenses.json';
const modules = JSON.parse(read(manifest));
const notices = read('THIRD_PARTY_NOTICES.md');
if (!modules.length) throw Error('Empty Vite license report');
for (const { name, version, text, identifier } of modules) {
  const license = text?.replaceAll('\r\n', '\n').trim();
  if (!license || !notices.includes('- ' + name + ' (' + identifier + ')') || !notices.includes(license)) {
    throw Error('Review THIRD_PARTY_NOTICES.md for ' + name + '@' + version);
  }
}
if (!notices.includes('END OF TERMS AND CONDITIONS')) throw Error('Missing Apache license');
const lock = JSON.parse(read('package-lock.json'));
const server = Object.entries(lock.packages)
  .filter(([path, pkg]) => path && !pkg.dev)
  .map(([path, pkg]) => {
    if (!pkg.license) throw Error('Missing license metadata for ' + path);
    return path.split('node_modules/').pop() + '@' + pkg.version + ' — ' + pkg.license;
  })
  .sort();
const header = modules
  .map(({ name, version }) => name + '@' + version)
  .sort()
  .join('\n');
writeFileSync('dist/web/LICENSE.txt', readFileSync('LICENSE'));
writeFileSync(
  'dist/web/THIRD_PARTY_NOTICES.txt',
  notices +
    '\n\n## Версии в сборке интерфейса\n\n' +
    header +
    '\n\n## Серверные зависимости по package-lock.json\n\n' +
    server.join('\n') +
    '\n',
);
unlinkSync(manifest);
