import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountProvider, MaxAccountPair } from '../../shared/models.js';
import { ApiError } from './errors.js';
import { Registry } from './registry.js';
import { atomicWrite, privateRead } from './node-files.js';
import { maxCredentials } from './adapters.js';
import { parseOwn } from './json.js';

export interface MaxProfile {
  token: string;
  viewer_id?: string;
}

export function requireProfile(registry: Registry, id: string, provider?: AccountProvider) {
  const profile = registry.getAccount(id);
  if (!profile) throw new ApiError(404, 'account_missing', 'Аккаунт не найден');
  if (provider && profile.provider !== provider)
    throw new ApiError(400, 'wrong_provider', 'Аккаунт принадлежит другому сервису');
  return profile;
}

export function saveMaxProfile(registry: Registry, id: string, profile: MaxProfile) {
  requireProfile(registry, id, 'max');
  if (
    !/^[A-Za-z0-9_-]{100,4000}$/.test(profile.token) ||
    (profile.viewer_id !== undefined &&
      (!/^[1-9][0-9]{0,18}$/.test(profile.viewer_id) || BigInt(profile.viewer_id) > 9223372036854775807n))
  ) {
    throw new ApiError(400, 'invalid_max_profile', 'Проверьте токен и viewerId MAX');
  }
  const directory = registry.layout.accountDirectory(id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  atomicWrite(join(directory, 'max.json'), JSON.stringify(profile));
}

export function loadMaxProfile(registry: Registry, id: string): MaxProfile | undefined {
  requireProfile(registry, id, 'max');
  const path = join(registry.layout.accountDirectory(id), 'max.json');
  return existsSync(path) ? parseOwn<MaxProfile>(privateRead(path).toString()) : undefined;
}

export function resolveMaxPair(registry: Registry, pair: MaxAccountPair) {
  if (pair.server === pair.client) throw new ApiError(400, 'same_max_account', 'Выберите два разных аккаунта MAX');
  const server = loadMaxProfile(registry, pair.server);
  const client = loadMaxProfile(registry, pair.client);
  if (server?.viewer_id && server.viewer_id === client?.viewer_id)
    throw new ApiError(400, 'same_max_account', 'Выберите два разных аккаунта MAX');
  return maxCredentials({ server_uid: server?.viewer_id, server_token: server?.token, client_token: client?.token });
}

// OpenFlux v0.17.1 excludes these Mail.ru login cookies from peer cookie exchange.
const mailruLoginCookies = new Set([
  'Mpop',
  't',
  'sdcs',
  'ssdc',
  'ssdc_info',
  'act',
  'p',
  'oid',
  'mrcu',
  'mrhc',
  'VID',
]);
export function mailruConfigured(registry: Registry, id: string) {
  return existsSync(join(registry.layout.accountDirectory(id), 'mailru.json'));
}

export function saveMailruProfile(registry: Registry, id: string, text: string) {
  const invalid = () =>
    new ApiError(
      400,
      'invalid_mailru_cookies',
      'Нужен экспорт cookies Mail.ru в формате Netscape с действующей cookie Mpop для cloud.mail.ru',
    );
  if (typeof text !== 'string' || Buffer.byteLength(text) > 48000) throw invalid();
  const jar: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    const fields = line.replace(/^#HttpOnly_/, '').split('\t');
    if (fields.length !== 7) throw invalid();
    const [host, subdomains, path, secure, expiry, key, value] = fields as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const domain = host.toLowerCase().replace(/^\./, '');
    if (domain !== 'cloud.mail.ru' && !(domain === 'mail.ru' && subdomains === 'TRUE')) continue;
    if (!mailruLoginCookies.has(key) || path !== '/') continue;
    if (!['TRUE', 'FALSE'].includes(secure) || !['TRUE', 'FALSE'].includes(subdomains) || !/^\d+$/.test(expiry))
      throw invalid();
    if (Number(expiry) !== 0 && Number(expiry) <= Date.now() / 1000) continue;
    if (!/^[\x20-\x7e]+$/.test(value) || /[;"\\]/.test(value)) throw invalid();
    if (jar[key] !== undefined && jar[key] !== value) throw invalid();
    jar[key] = value;
  }
  if (!jar.Mpop) throw invalid();
  const directory = registry.layout.accountDirectory(id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  atomicWrite(join(directory, 'mailru.json'), JSON.stringify(jar));
}
