import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PanelUpdateStatus } from '../../shared/models.js';
import { atomicWrite, privateRead } from './node-files.js';
import { rejectSymlinks } from './registry.js';
import { obj, parseOutside, parseOwn, str } from './json.js';
import { errorKind, log } from './log.js';
import { ApiError } from './errors.js';
import type { PanelInstaller } from './panel-installer.js';
import { panelVersion } from './version.js';

export const ANNOUNCEMENT_URL = 'https://github.com/mikhailov-v/OpenFlux-Panel/releases/latest/download/latest.json';
const HOUR = 3_600_000;
/** After a successful check; after a failed one the panel tries again sooner. */
const CHECK_EVERY = 24 * HOUR,
  RETRY_EVERY = 6 * HOUR;
/** The announcement is a few lines; anything larger is not one. */
const MAX_BODY = 64 * 1024,
  MAX_NOTES = 4000;
/** A manual check asks at most this often; repeated clicks get the last answer. */
const MANUAL_EVERY = 60_000;

interface Announcement {
  version: string;
  date: string | null;
  notes: string;
}
interface Data {
  enabled: boolean;
  /** Last request, successful or not. */
  attempted_at: number;
  /** Last answer, including "not modified". */
  checked_at: number;
  etag?: string;
  latest: Announcement | null;
}

/** `1.2.3` (an optional `v` and a suffix such as `-dev` are ignored) as numbers. */
function semver(version: string): [number, number, number] | undefined {
  const m = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:[-+][0-9A-Za-z.-]{1,40})?$/.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}
/** Whether `candidate` is a later release than `current`; false when either is not a version. */
export function newerVersion(candidate: string, current: string): boolean {
  const c = semver(candidate),
    k = semver(current);
  if (!c || !k) return false;
  for (let i = 0; i < 3; i++) if (c[i] !== k[i]) return c[i]! > k[i]!;
  return false;
}

/** Checking for releases never starts installation. */
export class PanelUpdates {
  private path: string;
  private data: Data;
  private timer?: ReturnType<typeof setInterval>;
  private first?: ReturnType<typeof setTimeout>;
  private checking?: Promise<void>;
  private abort = new AbortController();
  constructor(
    dataDirectory: string,
    private request: typeof fetch = fetch,
    private now = Date.now,
    private current = () => panelVersion().version,
    private installer?: PanelInstaller,
  ) {
    const directory = join(dataDirectory, 'panel-updates');
    rejectSymlinks(directory);
    mkdirSync(directory, { mode: 0o700, recursive: true });
    this.path = join(directory, 'state.json');
    this.data = existsSync(this.path)
      ? parseOwn<Data>(privateRead(this.path).toString())
      : { enabled: true, attempted_at: 0, checked_at: 0, latest: null };
  }
  private save() {
    atomicWrite(this.path, JSON.stringify(this.data));
  }
  status(): PanelUpdateStatus {
    const latest = this.data.latest,
      current = this.current();
    return {
      ...(this.installer && { can_install: true, installation: this.installer.status() }),
      enabled: this.data.enabled,
      current,
      checked_at: this.data.checked_at ? new Date(this.data.checked_at).toISOString() : null,
      latest,
      available: !!latest && newerVersion(latest.version, current),
      failed: this.data.attempted_at > this.data.checked_at,
    };
  }
  async install(version: string) {
    const status = this.status();
    if (!status.available || status.latest?.version !== version || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version))
      throw new ApiError(409, 'update_changed', 'Проверьте доступную версию ещё раз');
    if (!this.installer)
      throw new ApiError(409, 'update_unsupported', 'Для этой установки требуется обновление из терминала');
    return this.installer.start(version);
  }
  /** Turning checks on asks right away if the last answer is old. */
  configure(enabled: boolean): PanelUpdateStatus {
    this.data.enabled = enabled;
    this.save();
    if (enabled) void this.tick();
    return this.status();
  }
  /** The owner asks now, even with daily checks off. */
  async checkNow(): Promise<PanelUpdateStatus> {
    if (this.checking) await this.checking;
    else if (this.now() - this.data.attempted_at >= MANUAL_EVERY) {
      this.checking = this.check().finally(() => (this.checking = undefined));
      await this.checking;
    }
    return this.status();
  }
  /** The first check waits a minute so it does not compete with node startup. */
  start() {
    this.first = setTimeout(() => void this.tick(), 60_000);
    this.first.unref();
    this.timer = setInterval(() => void this.tick(), HOUR);
    this.timer.unref();
  }
  close() {
    clearTimeout(this.first);
    clearInterval(this.timer);
    this.abort.abort();
  }
  /** Checks if checks are on and the last one is due; never throws. */
  async tick(): Promise<void> {
    if (this.checking) return this.checking;
    const wait = this.data.checked_at >= this.data.attempted_at ? CHECK_EVERY : RETRY_EVERY;
    if (!this.data.enabled || this.abort.signal.aborted || this.now() - this.data.attempted_at < wait) return;
    this.checking = this.check().finally(() => (this.checking = undefined));
    return this.checking;
  }
  private async check() {
    this.data.attempted_at = this.now();
    try {
      const response = await this.request(ANNOUNCEMENT_URL, {
        headers: {
          'user-agent': 'openflux-panel',
          ...(this.data.etag ? { 'if-none-match': this.data.etag } : {}),
        },
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]),
      });
      if (response.status === 304) {
        await response.body?.cancel();
      } else if (response.ok) {
        const length = Number(response.headers.get('content-length') ?? 0);
        if (length > MAX_BODY) throw Error('announcement too large');
        const text = await response.text();
        if (text.length > MAX_BODY) throw Error('announcement too large');
        const body = obj(parseOutside(text));
        const version = str(body.version) ?? '';
        if (!semver(version)) throw Error('announcement has an unexpected version');
        const date = str(body.date);
        this.data.latest = {
          version,
          date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
          notes: (str(body.notes) ?? '').trim().slice(0, MAX_NOTES),
        };
        const etag = response.headers.get('etag');
        if (etag && etag.length < 200) this.data.etag = etag;
        else delete this.data.etag;
      } else {
        await response.body?.cancel();
        throw Error('announcement answered ' + response.status);
      }
      this.data.checked_at = this.data.attempted_at;
      if (this.status().available) log.info({ version: this.data.latest?.version }, 'new panel version available');
    } catch (error) {
      if (!this.abort.signal.aborted)
        log.warn(
          { cause: errorKind(error), reason: error instanceof Error ? error.message : undefined },
          'panel update check failed',
        );
    } finally {
      if (!this.abort.signal.aborted) this.save();
    }
  }
}
