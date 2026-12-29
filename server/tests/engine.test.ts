import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, chmodSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ENGINE_REPOSITORIES,
  Engines,
  EngineError,
  PINNED_RELEASES,
  architecture,
  verifyElf,
  type EngineIO,
} from '../core/engine.js';
import { ENGINE_VERSIONS } from '../core/adapters.js';
import { trusting } from './engine-fixture.js';
import { toPublicError } from '../core/errors.js';
import { engineErrorMessages } from '../../shared/engine-errors.js';
const code = (error: unknown) => (error instanceof EngineError ? error.code : String(error));
function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'openflux-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function binary(arch = architecture()) {
    const b = Buffer.alloc(128);
    b.write('ELF', 1);
    b[0] = 127;
    b[4] = 2;
    b[5] = 1;
    b.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18);
    return b;
  }
  const bytes = binary();
  let count = 0;
  // Fake 128-byte packages must not depend on the device's /tmp tmpfs capacity.
  const io: EngineIO = {
    freeBytes: () => 1024 * 1024 * 1024,
    download: async () => {
      count++;
      return bytes;
    },
    releases: trusting(bytes),
  };
  return { root, bytes, io, count: () => count, binary };
}
test('verified versions coexist and a repeated install downloads nothing', async (t) => {
  const f = fixture(t);
  const engines = new Engines(f.root, f.io);
  await engines.install('v0.17.1');
  await engines.install('v0.17.2');
  const downloads = f.count();
  await engines.install('v0.17.1');
  assert.equal(f.count(), downloads);
  assert.equal(engines.list().length, 2);
});
test('checksum and network failure leave the installed binary untouched', async (t) => {
  const f = fixture(t);
  const engines = new Engines(f.root, f.io);
  await engines.install('v0.17.1');
  const path = join(f.root, 'runtime/engines/v0.17.1', architecture(), 'openflux');
  const before = readFileSync(path);
  // A release replaced upstream: the file differs from the one that was pinned.
  const replaced = Buffer.concat([f.bytes, Buffer.from('changed')]);
  const bad = new Engines(f.root, { ...f.io, download: async () => replaced });
  await assert.rejects(bad.install('v0.17.2'), (error) => code(error) === 'checksum_mismatch');
  await assert.rejects(
    new Engines(f.root, {
      ...f.io,
      download: async () => {
        throw Error('network with secret');
      },
    }).install('v0.17.2'),
    /^Error: Engine download failed; current version unchanged$/,
  );
  assert.deepEqual(readFileSync(path), before);
  assert.equal(engines.verify('v0.17.1').version, 'v0.17.1');
  assert.equal(existsSync(join(f.root, 'runtime/engines/v0.17.2', architecture())), false);
  assert.equal(existsSync(join(f.root, 'runtime/.engine-lock')), false);
});
test('architecture, version, ambiguous hashes and a corrupted binary rejected', async (t) => {
  const f = fixture(t);
  const engines = new Engines(f.root, f.io);
  assert.throws(() => architecture('darwin', 'arm64'));
  assert.throws(() => architecture('linux', 'ia32'));
  verifyElf(f.binary('arm64'), 'arm64');
  verifyElf(f.binary('amd64'), 'amd64');
  assert.throws(() => verifyElf(f.binary('arm64'), 'amd64'));
  await assert.rejects(engines.install('v0.18.0'), (error) => code(error) === 'version_unverified');
  await assert.rejects(engines.install('../bad'));
  await engines.install('v0.17.1');
  chmodSync(join(f.root, 'runtime/engines/v0.17.1', architecture(), 'openflux'), 0o700);
  writeFileSync(join(f.root, 'runtime/engines/v0.17.1', architecture(), 'openflux'), Buffer.alloc(64));
  assert.throws(() => engines.verify('v0.17.1'));
});
test('an active operation cannot be stolen or run concurrently', async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const engines = new Engines(f.root, {
    ...f.io,
    download: async (url, limit) => {
      await gate;
      return f.io.download(url, limit);
    },
  });
  const pending = engines.install('v0.17.1');
  await assert.rejects(engines.install('v0.17.2'), /busy/);
  assert.throws(() => engines.recover(), /active/);
  release();
  await pending;
});
test('privileged helper rejects arbitrary services, paths and extra arguments', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const args of [
    ['restart', 'ssh.service'],
    ['start', '../boards'],
    ['restart', 'a'.repeat(32), 'extra'],
    ['shell', 'a'.repeat(32)],
  ]) {
    const result = spawnSync('/bin/bash', ['installer/panel-ctl', ...args]);
    assert.equal(result.status, 2);
  }
});

test('insufficient disk space fails before downloads', async (t) => {
  const f = fixture(t);
  const good = new Engines(f.root, f.io);
  await good.install('v0.17.1');
  const count = f.count();
  const full = new Engines(f.root, { ...f.io, freeBytes: () => 0 });
  await assert.rejects(full.install('v0.17.2'), /free disk/);
  assert.equal(f.count(), count);
  assert.equal(good.verify('v0.17.1').version, 'v0.17.1');
});

test('killed installer leaves no published version and can be explicitly recovered', { timeout: 15000 }, async (t) => {
  const { spawn } = await import('node:child_process');
  const { default: EventEmitter } = await import('node:events');
  const once = (emitter: NodeJS.EventEmitter, event: string) => EventEmitter.once(emitter, event);
  const f = fixture(t);
  const moduleUrl = new URL('../core/engine.js', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { Engines } from ${JSON.stringify(moduleUrl)};
    const engines = new Engines(process.argv[1], {
      freeBytes: () => 1024 * 1024 * 1024,
      download: () => { console.log('downloading'); return new Promise(() => setInterval(() => {}, 1000)); }
    });
    await engines.install('v0.17.1');
  `,
      f.root,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  t.after(() => {
    child.kill('SIGKILL');
  });
  const closed = once(child, 'close');
  const [chunk] = (await once(child.stdout, 'data')) as [Buffer];
  assert.equal(chunk.toString().trim(), 'downloading');
  child.kill('SIGKILL');
  await closed;
  const engines = new Engines(f.root, f.io);
  assert.deepEqual(engines.list(), []);
  await assert.rejects(engines.install('v0.17.1'), /busy or interrupted/);
  engines.recover();
  await engines.install('v0.17.1');
  assert.equal(engines.list().length, 1);
});
test('engine failures carry a code the owner sees as a Russian message', async (t) => {
  const f = fixture(t);
  const engines = new Engines(f.root, f.io);
  assert.throws(
    () => engines.verify('v0.17.1'),
    (error) => code(error) === 'engine_missing',
  );
  await assert.rejects(
    new Engines(f.root, { ...f.io, freeBytes: () => 0 }).install('v0.17.1'),
    (error) => code(error) === 'disk_space',
  );
  const broken = new Engines(f.root, {
    ...f.io,
    download: async () => {
      throw new Error('getaddrinfo ENOTFOUND github.com');
    },
  });
  await assert.rejects(broken.install('v0.17.1'), (error) => code(error) === 'engine_failed');

  const shown = toPublicError(new EngineError('disk_space', 'At least 512 MiB free disk space is required'));
  assert.deepEqual([shown.status, shown.code, shown.message], [409, 'disk_space', engineErrorMessages.disk_space]);
  // Other errors never show their own text.
  const hidden = toPublicError(new Error('/home/user/secret path'));
  assert.deepEqual([hidden.status, hidden.code], [500, 'operation_failed']);
  assert.ok(!hidden.message.includes('secret'));
});

test('every supported version is pinned for both architectures', () => {
  for (const version of ENGINE_VERSIONS) {
    const pin = PINNED_RELEASES[version];
    assert.ok(pin, version + ' has no pinned release');
    assert.ok(ENGINE_REPOSITORIES.includes(pin.repository), version + ' comes from an unknown repository');
    assert.match(pin.commit, /^[a-f0-9]{40}$/);
    for (const arch of ['arm64', 'amd64'] as const) assert.match(pin.sha256[arch], /^[a-f0-9]{64}$/);
  }
});
test('a release is downloaded from its own repository and records its pinned commit', async (t) => {
  const f = fixture(t);
  const urls: string[] = [];
  const engines = new Engines(f.root, {
    ...f.io,
    download: async (url) => {
      urls.push(url);
      return f.bytes;
    },
    releases: {
      ...trusting(f.bytes, ['v0.17.1']),
      ...trusting(f.bytes, ['v0.18.0'], 'OpenFluxTeam/OpenFlux'),
    },
  });
  const arch = architecture();
  assert.equal((await engines.install('v0.18.0')).repository, 'OpenFluxTeam/OpenFlux');
  await engines.install('v0.17.1');
  assert.deepEqual(urls, [
    `https://github.com/OpenFluxTeam/OpenFlux/releases/download/v0.18.0/openflux-linux-${arch}`,
    `https://github.com/p1neappleXpress/OpenFlux/releases/download/v0.17.1/openflux-linux-${arch}`,
  ]);
  assert.ok(engines.list().every((i) => i.source_commit === 'a'.repeat(40)));
  assert.equal(existsSync(join(f.root, 'runtime/upstream')), false);
  assert.deepEqual(
    engines.list().map((i) => [i.version, i.repository]),
    [
      ['v0.17.1', 'p1neappleXpress/OpenFlux'],
      ['v0.18.0', 'OpenFluxTeam/OpenFlux'],
    ],
  );
});
test('a package records its repository and must match the pin', async (t) => {
  const f = fixture(t);
  await new Engines(f.root, f.io).install('v0.17.1');
  const meta = join(f.root, 'runtime/engines/v0.17.1', architecture(), 'engine.json');
  const info = JSON.parse(readFileSync(meta, 'utf8')) as Record<string, unknown>;
  // Installed before the panel recorded the repository: it came from the original project.
  delete info.repository;
  writeFileSync(meta, JSON.stringify(info));
  assert.equal(new Engines(f.root, f.io).verify('v0.17.1').version, 'v0.17.1');
  const fork = { ...f.io, releases: trusting(f.bytes, ['v0.17.1'], 'OpenFluxTeam/OpenFlux') };
  assert.throws(
    () => new Engines(f.root, fork).verify('v0.17.1'),
    (error) => code(error) === 'engine_damaged',
  );
  writeFileSync(meta, JSON.stringify({ ...info, repository: 'someone/OpenFlux' }));
  assert.throws(
    () => new Engines(f.root, { ...f.io, releases: {} }).verify('v0.17.1'),
    (error) => code(error) === 'engine_damaged',
  );
});
test('an installed pinned version no longer verifies if its pin changes', async (t) => {
  const f = fixture(t);
  await new Engines(f.root, f.io).install('v0.17.1');
  const other = trusting(Buffer.from('another binary'));
  assert.throws(
    () => new Engines(f.root, { ...f.io, releases: other }).verify('v0.17.1'),
    (error) => code(error) === 'engine_damaged',
  );
  // Versions installed before pinning keep their own checksum check.
  assert.equal(new Engines(f.root, { ...f.io, releases: {} }).verify('v0.17.1').version, 'v0.17.1');
});
test('a damaged package is isolated and only a verified reinstallation replaces it', async (t) => {
  const f = fixture(t);
  const engines = new Engines(f.root, f.io);
  await engines.install('v0.17.1');
  await engines.install('v0.17.2');
  const path = join(f.root, 'runtime/engines/v0.17.1', architecture(), 'openflux');
  rmSync(path);
  assert.deepEqual(engines.inventory().damaged, [{ version: 'v0.17.1', architecture: architecture() }]);
  assert.deepEqual(
    engines.list().map((e) => e.version),
    ['v0.17.2'],
  );
  await assert.rejects(new Engines(f.root, { ...f.io, download: async () => Buffer.from('bad') }).install('v0.17.1'));
  assert.equal(engines.list().length, 1);
  await engines.install('v0.17.1');
  assert.equal(engines.list().length, 2);
  assert.deepEqual(readFileSync(path), f.bytes);
});
