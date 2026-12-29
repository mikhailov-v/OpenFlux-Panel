import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { rejectSymlinks } from './registry.js';
export const identifier = () => randomUUID().replaceAll('-', '');
export const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
export function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function privateRead(path: string, max = 128 * 1024): Buffer {
  rejectSymlinks(path);
  const st = lstatSync(path);
  if (!st.isFile() || st.size > max || st.mode & 0o077) throw Error('Invalid private file');
  return readFileSync(path);
}
export function atomicWrite(path: string, value: Buffer | string) {
  rejectSymlinks(path);
  const temporary = path + '.partial-' + identifier();
  const fd = openSync(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY,
    0o600,
  );
  try {
    writeFileSync(fd, value);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally {
    rmSync(temporary, { force: true });
  }
}
export function publishRevision(directory: string, revision: string, files: Record<string, string>) {
  const revisions = join(directory, 'revisions');
  rejectSymlinks(revisions);
  mkdirSync(revisions, { recursive: true, mode: 0o700 });
  const target = join(revisions, revision);
  rejectSymlinks(target);
  if (existsSync(target)) {
    verifyRevision(directory, revision);
    return;
  }
  const stage = target + '.partial';
  rejectSymlinks(stage);
  if (existsSync(stage)) rmSync(stage, { recursive: true });
  mkdirSync(stage, { mode: 0o700 });
  try {
    const hashes: Record<string, string> = {};
    for (const [name, content] of Object.entries(files)) {
      atomicWrite(join(stage, name), content);
      hashes[name] = sha(content);
    }
    atomicWrite(join(stage, 'manifest.json'), JSON.stringify(hashes));
    syncDirectory(stage);
    renameSync(stage, target);
    syncDirectory(revisions);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
export function verifyRevision(directory: string, revision: string) {
  if (!/^[a-f0-9]{32}$/.test(revision)) throw Error('Invalid revision');
  const path = join(directory, 'revisions', revision);
  const hashes = JSON.parse(privateRead(join(path, 'manifest.json')).toString()) as Record<string, string>;
  const names = Object.keys(hashes);
  if (
    !['settings.json', 'node.conf', 'client.conf', 'channel.key'].every((n) => names.includes(n)) ||
    names.some(
      (n) =>
        ![
          'settings.json',
          'node.conf',
          'client.conf',
          'channel.key',
          'yandex-cookies.txt',
          'max.json',
          'account-id',
          // Revisions of nodes moved from the Python panel still carry its unit name; unused now.
          'legacy-name',
        ].includes(n),
    )
  )
    throw Error('Invalid revision manifest');
  for (const [name, hash] of Object.entries(hashes))
    if (sha(privateRead(join(path, name))) !== hash) throw Error('Configuration was modified outside panel');
}
export function switchRevision(directory: string, revision: string) {
  verifyRevision(directory, revision);
  const temporary = join(directory, '.current-' + identifier());
  symlinkSync('revisions/' + revision, temporary);
  renameSync(temporary, join(directory, 'current'));
  syncDirectory(directory);
}
export function currentRevision(directory: string): string {
  const link = readlinkSync(join(directory, 'current'));
  if (!/^revisions\/[a-f0-9]{32}$/.test(link)) throw Error('Invalid revision pointer');
  return link.slice('revisions/'.length);
}
