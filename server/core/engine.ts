import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { rejectSymlinks } from './registry.js';
import type { EngineErrorCode } from '../../shared/engine-errors.js';
import {
  devName,
  devVersion,
  buildLocal,
  BuilderUnavailableError,
  BuildSpaceError,
  type Revision,
} from './experimental.js';
import { parseOwn } from './json.js';

/**
 * GitHub repositories the panel downloads OpenFlux releases from: the original project and
 * its fork OpenFluxTeam. Each pinned release names the one it comes from.
 */
export const ENGINE_REPOSITORIES = ['p1neappleXpress/OpenFlux', 'OpenFluxTeam/OpenFlux'] as const;
export type EngineRepository = (typeof ENGINE_REPOSITORIES)[number];
/** An engine operation failed. The message is for the journal and the CLI; the owner sees the code's text. */
export class EngineError extends Error {
  constructor(
    readonly code: EngineErrorCode,
    message: string,
  ) {
    super(message);
  }
}
export type Architecture = 'arm64' | 'amd64';
export interface EngineInfo {
  version: string;
  architecture: Architecture;
  sha256: string;
  /** The commit the release's tag pointed to when the version was pinned. */
  source_commit: string;
  /** Absent in packages installed before the panel knew more than one repository: the original. */
  repository?: EngineRepository;
  bytes: number;
  /**
   * `pinned`: the binary and the tag commit matched {@link PINNED_RELEASES}.
   * `upstream-sha256`: installed by an older panel against the release's own SHA256SUMS.
   */
  verification: 'pinned' | 'upstream-sha256' | 'local';
}
/**
 * What a release must contain: where it is published and the binaries' SHA-256. The commit its
 * tag pointed to is recorded for reference: the binary is trusted by its checksum alone.
 */
export interface PinnedRelease {
  repository: EngineRepository;
  commit: string;
  sha256: Record<Architecture, string>;
}
/**
 * Engine releases the panel installs. A release whose binaries were replaced upstream after they
 * were checked here no longer installs. Adding a version is a deliberate step: check the release, then copy
 * its SHA256SUMS lines for linux-arm64/amd64 and the commit of `git ls-remote <repo> refs/tags/<v>^{}`.
 */
export const PINNED_RELEASES: Readonly<Record<string, PinnedRelease>> = {
  // The same commit and binaries are published by OpenFluxTeam/OpenFlux.
  'v0.17.1': {
    repository: 'p1neappleXpress/OpenFlux',
    commit: 'f492a1a33b7581ad8f88118f97e0b866adda3cdc',
    sha256: {
      arm64: '053456982e0668d60f7533c91ec4703870553b5022403abfd072dbf1fe57483d',
      amd64: 'c0d00461e8cc59e48429b239fd8044b1c1aaa3769968a7c9160c488f4bd63f3b',
    },
  },
  // Built from the fork's release/v0.18.0 branch (v0.16.0 and its script host), not from v0.17.1.
  'v0.18.0': {
    repository: 'OpenFluxTeam/OpenFlux',
    commit: 'ae3a824a53e97df871e6b495644b0b1d50644f32',
    sha256: {
      arm64: 'c81f7d48fbc47f951491d13e0e1bc4f8528ec44ef24c0f66d0aff37b439c1a16',
      amd64: 'bc908ede7b3384cca600c1146528963943a462b6d344171ca08f2e1f85efbb38',
    },
  },
};
/** The upstream project as the panel sees it; tests replace it. */
export interface EngineIO {
  freeBytes?(directory: string): number;
  download(url: string, limit: number): Promise<Buffer>;
  /** Defaults to {@link PINNED_RELEASES}. */
  build?: (commit: string, progress: (phase: string) => void) => Promise<Buffer>;
  releases?: Readonly<Record<string, PinnedRelease>>;
}
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export function architecture(platform = process.platform, arch: string = process.arch): Architecture {
  if (platform !== 'linux' || !['arm64', 'x64'].includes(arch))
    throw new EngineError('unsupported_platform', 'Only Linux arm64/amd64 are supported');
  return arch === 'x64' ? 'amd64' : 'arm64';
}
function versionName(version: string): string {
  if ((!devVersion.test(version) && !/^v\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) || version.includes('\n'))
    throw new EngineError('invalid_version', 'Specify a stable version, for example v0.17.1');
  return version;
}
export function verifyElf(data: Buffer, arch: Architecture): void {
  if (
    data.length < 64 ||
    data.subarray(0, 4).toString('hex') !== '7f454c46' ||
    data[4] !== 2 ||
    data[5] !== 1 ||
    data.readUInt16LE(18) !== (arch === 'arm64' ? 183 : 62)
  ) {
    throw new EngineError('checksum_mismatch', 'Downloaded binary has an unsupported ELF architecture');
  }
}
export async function download(url: string, limit: number): Promise<Buffer> {
  // A 30 MiB binary takes longer than two minutes on a slow connection.
  // Keep metadata bounded more tightly, and abort a silent connection promptly.
  const controller = new AbortController();
  const totalTimer = setTimeout(
    () => controller.abort(new EngineError('download_failed', 'Release download timed out; current version unchanged')),
    limit <= 1024 * 1024 ? 120_000 : 600_000,
  );
  totalTimer.unref();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const activity = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => controller.abort(new EngineError('download_failed', 'Release download stalled; current version unchanged')),
      30_000,
    );
    idleTimer.unref();
  };
  try {
    for (let redirects = 0; redirects <= 5; redirects++) {
      const target = new URL(url);
      if (
        target.protocol !== 'https:' ||
        target.username ||
        target.password ||
        (target.port && target.port !== '443') ||
        !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(
          target.hostname,
        )
      ) {
        throw new EngineError('download_failed', 'Unexpected download host');
      }
      activity();
      const response = await fetch(target, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { 'User-Agent': 'OpenFlux-panel' },
      });
      activity();
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) throw new EngineError('download_failed', 'Invalid download redirect');
        url = new URL(location, target).href;
        continue;
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new EngineError('download_failed', 'Release download failed');
      }
      if (Number(response.headers.get('content-length') || 0) > limit) {
        await response.body.cancel();
        throw new EngineError('download_failed', 'Download exceeds size limit');
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > limit) throw new EngineError('download_failed', 'Download exceeds size limit');
        if (chunk.length) activity();
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    }
    throw new EngineError('download_failed', 'Too many download redirects');
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
  }
}

function syncDir(path: string) {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function write(path: string, content: Buffer | string, mode: number) {
  const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class Engines {
  readonly root: string;
  readonly runtime: string;
  private readonly io: EngineIO;
  private readonly releases: Readonly<Record<string, PinnedRelease>>;
  constructor(root: string, io: EngineIO = { download }) {
    this.root = resolve(root);
    this.runtime = join(this.root, 'runtime');
    this.io = io;
    this.releases = io.releases ?? PINNED_RELEASES;
    for (const path of [this.root, this.runtime, join(this.runtime, 'engines')]) {
      rejectSymlinks(path);
      mkdirSync(path, { recursive: true, mode: 0o700 });
    }
  }
  private gate<T>(action: () => T): T {
    const gate = join(this.runtime, '.engine-gate');
    try {
      mkdirSync(gate, { mode: 0o700 });
    } catch {
      throw new EngineError('engine_busy', 'Engine lock transition is busy or interrupted; inspect .engine-gate');
    }
    try {
      return action();
    } finally {
      rmSync(gate, { recursive: true, force: true });
    }
  }
  private lock() {
    return this.gate(() => {
      const path = join(this.runtime, '.engine-lock');
      try {
        mkdirSync(path, { mode: 0o700 });
      } catch {
        throw new EngineError(
          'engine_busy',
          'Engine operation is busy or interrupted; use engine recover after its process exits',
        );
      }
      try {
        write(join(path, 'owner.json'), JSON.stringify({ pid: process.pid }), 0o600);
      } catch (error) {
        rmSync(path, { recursive: true, force: true });
        throw error;
      }
      return () => rmSync(path, { recursive: true, force: true });
    });
  }
  recover(): void {
    this.gate(() => {
      const lock = join(this.runtime, '.engine-lock');
      rejectSymlinks(lock);
      if (!existsSync(lock)) return;
      let pid: number;
      try {
        pid = parseOwn<{ pid: number }>(readFileSync(join(lock, 'owner.json'), 'utf8')).pid;
      } catch {
        throw new EngineError('engine_busy', 'Incomplete lock metadata; manual inspection is required');
      }
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new EngineError('engine_busy', 'Invalid lock owner');
      try {
        process.kill(pid, 0);
        throw new EngineError('engine_busy', 'Lock owner is still running');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH')
          throw new EngineError('engine_busy', 'Cannot recover an active lock');
      }
      // Explicit recovery only; no automatic age-based stealing of an active operation.
      rmSync(lock, { recursive: true });
    });
  }
  private path(version: string, arch: Architecture) {
    if (!['arm64', 'amd64'].includes(arch)) throw new EngineError('unsupported_platform', 'Unsupported architecture');
    return join(this.runtime, 'engines', versionName(version), arch);
  }
  verify(version: string, arch = architecture()): EngineInfo {
    const directory = this.path(version, arch);
    rejectSymlinks(directory);
    const binary = join(directory, 'openflux');
    const meta = join(directory, 'engine.json');
    if (!existsSync(directory)) throw new EngineError('engine_missing', `Engine ${version} is not installed`);
    rejectSymlinks(binary);
    rejectSymlinks(meta);
    if (!lstatSync(binary).isFile() || !(lstatSync(binary).mode & 0o100) || !lstatSync(meta).isFile())
      throw new EngineError('engine_damaged', 'Incomplete engine package');
    if (lstatSync(binary).size > 128 * 1024 * 1024 || lstatSync(meta).size > 16384)
      throw new EngineError('engine_damaged', 'Invalid engine package');
    const data = readFileSync(binary);
    const info = JSON.parse(readFileSync(meta, 'utf8')) as EngineInfo;
    verifyElf(data, arch);
    const pin = this.releases[version];
    const dev = devVersion.test(version);
    if (dev && (version !== 'dev-' + info.source_commit?.slice(0, 12) || info.repository !== 'OpenFluxTeam/OpenFlux'))
      throw new EngineError('engine_damaged', 'Invalid local metadata');
    if (
      info.version !== version ||
      info.architecture !== arch ||
      info.sha256 !== sha(data) ||
      info.bytes !== data.length ||
      !/^[a-f0-9]{40}$/.test(info.source_commit) ||
      (dev
        ? info.verification !== 'local'
        : info.verification !== 'pinned' && info.verification !== 'upstream-sha256') ||
      (info.repository !== undefined && !ENGINE_REPOSITORIES.includes(info.repository)) ||
      (pin &&
        (info.sha256 !== pin.sha256[arch] ||
          info.source_commit !== pin.commit ||
          (info.repository ?? 'p1neappleXpress/OpenFlux') !== pin.repository))
    )
      throw new EngineError('engine_damaged', 'Engine package checksum or metadata mismatch');
    return info;
  }
  async replaceExperimental(
    revision: Revision,
    previous: string | null,
    prepare: () => Promise<void>,
    progress: (phase: string) => void,
  ) {
    if (previous !== null && (!devVersion.test(previous) || previous === devName(revision)))
      throw new EngineError('experimental_changed', 'Invalid replacement');
    return this.installPackage(devName(revision), architecture(), progress, { revision, previous, prepare });
  }
  async install(
    version: string,
    arch = architecture(),
    progress: (phase: string) => void = () => {},
  ): Promise<EngineInfo> {
    return this.installPackage(version, arch, progress);
  }
  private async installPackage(
    version: string,
    arch: Architecture,
    progress: (phase: string) => void,
    dev?: { revision: Revision; previous: string | null; prepare: () => Promise<void> },
  ): Promise<EngineInfo> {
    versionName(version);
    if (!['arm64', 'amd64'].includes(arch)) throw new EngineError('unsupported_platform', 'Unsupported architecture');
    const pin = this.releases[version];
    if (!pin && !dev)
      throw new EngineError('version_unverified', `Engine ${version} has no pinned release in PINNED_RELEASES`);
    const unlock = this.lock();
    let pending: string | undefined;
    let phase = 'preparation';
    try {
      if (dev) {
        const inventory = this.inventory();
        if (inventory.damaged.some((e) => devVersion.test(e.version) && e.architecture === arch))
          throw new EngineError('engine_damaged', 'Inspect the damaged local engine before replacing it');
        const installed = inventory.installed.filter((e) => devVersion.test(e.version) && e.architecture === arch);
        if (installed.length > 1 || (installed[0]?.version ?? null) !== dev.previous)
          throw new EngineError('experimental_changed', 'Unexpected previous version');
      }
      const destination = this.path(version, arch);
      rejectSymlinks(destination);
      const repair = existsSync(destination);
      if (repair) {
        try {
          return this.verify(version, arch);
        } catch (error) {
          if (dev || !lstatSync(destination).isDirectory()) throw error;
          // Keep the old directory untouched until a pinned replacement has been verified.
        }
      }
      const fs = statfsSync(this.runtime);
      const available = this.io.freeBytes?.(this.runtime) ?? fs.bavail * fs.bsize;
      if (available < 512 * 1024 * 1024)
        throw new EngineError('disk_space', 'At least 512 MiB free disk space is required');
      let binary: Buffer;
      if (dev) {
        phase = 'compiling';
        binary = await (this.io.build ?? buildLocal)(dev.revision.commit, progress);
      } else {
        phase = 'download';
        progress('downloading');
        binary = await this.io.download(
          `https://github.com/${pin!.repository}/releases/download/${version}/openflux-linux-${arch}`,
          128 * 1024 * 1024,
        );
        if (sha(binary) !== pin!.sha256[arch]) throw new EngineError('checksum_mismatch', 'Release checksum mismatch');
      }
      verifyElf(binary, arch);
      const info: EngineInfo = {
        version,
        architecture: arch,
        sha256: sha(binary),
        source_commit: dev?.revision.commit ?? pin!.commit,
        repository: dev ? 'OpenFluxTeam/OpenFlux' : pin!.repository,
        bytes: binary.length,
        verification: dev ? 'local' : 'pinned',
      };
      phase = 'publication';
      progress('publishing');
      mkdirSync(join(this.runtime, 'engines', version), { recursive: true, mode: 0o700 });
      pending = destination + '.partial-' + randomUUID();
      mkdirSync(pending, { mode: 0o700 });
      write(join(pending, 'openflux'), binary, 0o500);
      write(join(pending, 'engine.json'), JSON.stringify(info), 0o600);
      syncDir(pending);
      if (dev) {
        phase = 'replacement';
        await dev.prepare();
      }
      const damaged = repair ? destination + '.damaged-' + randomUUID() : undefined;
      if (damaged) renameSync(destination, damaged);
      try {
        renameSync(pending, destination);
        pending = undefined;
      } catch (error) {
        if (damaged) renameSync(damaged, destination);
        throw error;
      }
      if (damaged) rmSync(damaged, { recursive: true, force: true });
      if (dev?.previous) this.removePrevious(dev.previous);
      syncDir(join(this.runtime, 'engines', version));
      return info;
    } catch (error) {
      if (error instanceof EngineError) throw error;
      if (phase === 'compiling')
        throw new EngineError(
          error instanceof BuildSpaceError
            ? 'build_space'
            : error instanceof BuilderUnavailableError
              ? 'builder_unavailable'
              : 'build_failed',
          'Compilation failed',
        );
      if (phase === 'replacement') throw new EngineError('experimental_cleanup', 'Replacement failed');
      throw new EngineError('engine_failed', `Engine ${phase} failed; current version unchanged`);
    } finally {
      if (pending) rmSync(pending, { recursive: true, force: true });
      unlock();
    }
  }
  removePrevious(version: string) {
    if (!devVersion.test(version)) throw new EngineError('invalid_version', 'Invalid experimental version');
    const directory = join(this.runtime, 'engines', version);
    rejectSymlinks(directory);
    rmSync(directory, { recursive: true, force: true });
  }
  list(): EngineInfo[] {
    return this.inventory().installed;
  }
  inventory() {
    const installed: EngineInfo[] = [];
    const damaged: Pick<EngineInfo, 'version' | 'architecture'>[] = [];
    for (const version of readdirSync(join(this.runtime, 'engines'))) {
      if (!devVersion.test(version) && !/^v\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) continue;
      for (const arch of ['arm64', 'amd64'] as const)
        if (existsSync(this.path(version, arch))) {
          try {
            installed.push(this.verify(version, arch));
          } catch {
            damaged.push({ version, architecture: arch });
          }
        }
    }
    return { installed, damaged };
  }
}
