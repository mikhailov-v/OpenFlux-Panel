import { createHash, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Registry, rejectSymlinks } from './registry.js';
import { ApiError } from './errors.js';
import { one } from './sql.js';
const derive = promisify(pbkdf2);
export const SESSION_SECONDS = 12 * 3600;
/** Failed password checks allowed per client address within LOGIN_WINDOW_MS. */
export const LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 60_000;
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const csrfToken = (token: string) => digest('openflux-csrf:' + token);
interface Credential {
  salt: string;
  iterations: number;
  hash: string;
}
function validNewPassword(password: string) {
  return password.length >= 8 && Buffer.byteLength(password) <= 1024 && !/[\r\n\0]/.test(password);
}
export function credential(value: unknown): Credential {
  const c = value as Partial<Credential> | null;
  if (!c || !/^[a-f0-9]{32}$/.test(c.salt ?? '') || c.iterations !== 600000 || !/^[a-f0-9]{64}$/.test(c.hash ?? ''))
    throw new Error('Invalid password configuration');
  return { salt: c.salt!, iterations: c.iterations, hash: c.hash! };
}
export function saveCredential(root: string, value: Credential) {
  const registry = new Registry(root);
  try {
    // Serialize password replacement, including the offline CLI, with a file snapshot.
    registry.transaction((db) => {
      const path = join(registry.layout.data, 'password.json');
      rejectSymlinks(path);
      const temporary = path + '.' + randomBytes(8).toString('hex');
      const fd = openSync(
        temporary,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, JSON.stringify(credential(value)));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        renameSync(temporary, path);
      } finally {
        if (existsSync(temporary)) unlinkSync(temporary);
      }
      const directory = openSync(registry.layout.data, constants.O_RDONLY);
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
      db.exec('DELETE FROM panel_sessions; DELETE FROM login_limits;');
    });
  } finally {
    registry.close();
  }
}
export async function setPassword(root: string, password: string) {
  if (!validNewPassword(password)) throw new Error('Password must contain 8–1024 bytes without line breaks');
  const salt = randomBytes(16).toString('hex');
  const hash = (await derive(password, Buffer.from(salt, 'hex'), 600000, 32, 'sha256')).toString('hex');
  saveCredential(root, { salt, iterations: 600000, hash });
}
export class Auth {
  private verifying = 0;
  constructor(
    private registry: Registry,
    private now = () => Date.now(),
  ) {}
  private config(): Credential | undefined {
    const path = join(this.registry.layout.data, 'password.json');
    rejectSymlinks(path);
    if (!existsSync(path)) return;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 4096 || stat.mode & 0o077) throw new Error('Invalid password file permissions');
    return credential(JSON.parse(readFileSync(path, 'utf8')));
  }
  configured() {
    return !!this.config();
  }
  owner(token: string | undefined): string | undefined {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return;
    const config = this.config();
    if (!config) return;
    const owner = digest(token);
    return this.validOwner(owner, digest(JSON.stringify(config))) ? owner : undefined;
  }
  validOwner(owner: string, fingerprint?: string): boolean {
    const current = fingerprint ? undefined : this.config();
    const config = fingerprint ?? (current ? digest(JSON.stringify(current)) : '');
    return this.registry.transaction(
      (db) =>
        !!db
          .prepare('SELECT 1 FROM panel_sessions WHERE digest=? AND credential=? AND expires>?')
          .get(owner, config, this.now()),
    );
  }
  private async verifyPassword(password: string, ip: string): Promise<Credential> {
    const config = this.config();
    if (!config) throw new ApiError(409, 'password_not_set', 'Пароль панели ещё не задан');
    if (this.verifying >= 2) throw new ApiError(429, 'login_busy', 'Дождитесь завершения попытки входа');
    // Only failures count. The attempt is reserved before the slow hash so that
    // parallel requests cannot exceed the limit, and released after a success.
    // There is no shared bucket: a device guessing passwords must not lock out others.
    // The concurrency cap above bounds the total guessing rate.
    const bucket = digest(ip);
    this.registry.transaction((db) => {
      db.prepare('DELETE FROM login_limits WHERE expires<=?').run(this.now());
      const row = one<{ attempts: number }>(db, 'SELECT attempts FROM login_limits WHERE bucket=?', bucket);
      if ((row?.attempts ?? 0) >= LOGIN_ATTEMPTS)
        throw new ApiError(429, 'login_limited', 'Слишком много попыток. Подождите минуту');
      db.prepare('INSERT INTO login_limits VALUES (?,1,?) ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+1').run(
        bucket,
        this.now() + LOGIN_WINDOW_MS,
      );
    });
    this.verifying++;
    try {
      const actual = await derive(password, Buffer.from(config.salt, 'hex'), config.iterations, 32, 'sha256');
      if (
        !timingSafeEqual(actual, Buffer.from(config.hash, 'hex')) ||
        JSON.stringify(this.config()) !== JSON.stringify(config)
      )
        throw new ApiError(403, 'invalid_password', 'Неверный пароль');
      this.registry.transaction((db) => db.prepare('DELETE FROM login_limits WHERE bucket=?').run(bucket));
      return config;
    } finally {
      this.verifying--;
    }
  }
  async login(password: string, ip: string): Promise<string> {
    const config = await this.verifyPassword(password, ip);
    if (JSON.stringify(this.config()) !== JSON.stringify(config))
      throw new ApiError(403, 'invalid_password', 'Неверный пароль');
    const token = randomBytes(32).toString('hex');
    this.registry.transaction((db) => {
      db.prepare('DELETE FROM panel_sessions WHERE expires<=?').run(this.now());
      // Bound retained sessions even after many successful logins.
      db.exec(
        'DELETE FROM panel_sessions WHERE digest IN (SELECT digest FROM panel_sessions ORDER BY expires DESC LIMIT -1 OFFSET 63)',
      );
      db.prepare('INSERT INTO panel_sessions VALUES (?,?,?)').run(
        digest(token),
        digest(JSON.stringify(config)),
        this.now() + SESSION_SECONDS * 1000,
      );
    });
    return token;
  }
  /** Re-checks the password of a logged-in owner before a sensitive action; failures count toward the login limit. */
  async confirmPassword(owner: string, password: string, ip: string): Promise<void> {
    if (!this.validOwner(owner)) throw new ApiError(401, 'login_required', 'Нужно войти');
    await this.verifyPassword(password, ip);
  }
  async changePassword(owner: string, currentPassword: string, newPassword: string, ip: string): Promise<void> {
    if (!validNewPassword(newPassword))
      throw new ApiError(
        400,
        'invalid_password_format',
        'Новый пароль: минимум 8 символов и максимум 1024 байта, без перевода строки',
      );
    const config = await this.verifyPassword(currentPassword, ip);
    const salt = randomBytes(16).toString('hex');
    const hash = (await derive(newPassword, Buffer.from(salt, 'hex'), 600000, 32, 'sha256')).toString('hex');
    if (!this.validOwner(owner) || JSON.stringify(this.config()) !== JSON.stringify(config))
      throw new ApiError(401, 'login_required', 'Нужно войти');
    saveCredential(this.registry.layout.root, { salt, iterations: 600000, hash });
  }
  logout(owner: string) {
    this.registry.transaction((db) => db.prepare('DELETE FROM panel_sessions WHERE digest=?').run(owner));
  }
}
