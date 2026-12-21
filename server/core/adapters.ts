import { ApiError } from './errors.js';
import type { ExitMode, NodeSettings, TransportType, MaxCredentials } from '../../shared/models.js';
import { sha } from './node-files.js';
export const cupsRoomUrl =
  /^https:\/\/interview\.cups\.online\/live-coding\/\?room=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
/** Engine versions the adapters were checked with, oldest first. Each needs a pinned release. */
export const ENGINE_VERSIONS = ['v0.18.0'] as const;
export const adapters = [
  { type: 'telemost', title: 'Яндекс Телемост', cookies: false },
  { type: 'cupsonline', title: 'Cups.online', cookies: false },
  { type: 'boards', title: 'Яндекс Доска', cookies: false },
  { type: 'vyandex', title: 'Яндекс Документы (Volga)', cookies: true },
  { type: 'mailru', title: 'Mail.ru Docs', cookies: true },
  { type: 'oneme', title: 'MAX', cookies: false },
] as const;
export function maxCredentials(value: Partial<MaxCredentials> = {}, previous?: MaxCredentials): MaxCredentials {
  const result = { ...previous, ...value };
  if (
    ![result.server_token, result.client_token].every(
      (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{100,4000}$/.test(token),
    )
  )
    throw new ApiError(400, 'invalid_max_token', 'Нужны токены серверного и клиентского аккаунтов MAX');
  if (result.server_token === result.client_token)
    throw new ApiError(400, 'same_max_account', 'Сервер и клиент должны использовать разные аккаунты MAX');
  if (
    typeof result.server_uid !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(result.server_uid) ||
    BigInt(result.server_uid) > 9223372036854775807n
  )
    throw new ApiError(400, 'invalid_max_uid', 'Укажите viewerId серверного аккаунта MAX');
  return result as MaxCredentials;
}
export const resourceHash = (value: NodeSettings) =>
  sha(value.transport === 'oneme' ? 'oneme:' + value.max_uid : value.url);
export const maxTokenHash = (value: MaxCredentials) => sha('oneme-token:' + value.server_token);
export function settings(transport: string, url: string, mode: string, maxUid?: string): NodeSettings {
  if (!adapters.some((a) => a.type === transport))
    throw new ApiError(400, 'unsupported_transport', 'Для этого транспорта ещё нет проверенного адаптера');
  if (!['l3', 'l4'].includes(mode)) throw new ApiError(400, 'invalid_mode', 'Выберите L3 или L4');
  if (transport === 'oneme') {
    if (url !== '') throw new ApiError(400, 'unexpected_url', 'Для MAX ссылка не используется');
    if (!maxUid || !/^[1-9][0-9]{0,18}$/.test(maxUid))
      throw new ApiError(400, 'invalid_max_uid', 'Нужен viewerId серверного аккаунта MAX');
    return { transport, url: '', mode: mode as ExitMode, max_uid: maxUid };
  }
  if (typeof url !== 'string' || url.length > 500 || /[\s\x00-\x1f\x7f;#"'<>\\]/.test(url))
    throw new ApiError(400, 'invalid_url', 'Недопустимая ссылка');
  let normalized = '';
  if (transport === 'telemost' && /^https:\/\/telemost(?:\.360)?\.yandex\.ru\/j\/[0-9]{10,64}\/?$/.test(url))
    normalized = url.replace('telemost.360.', 'telemost.').replace(/\/$/, '');
  if (transport === 'boards' && /^https:\/\/boards\.yandex\.ru\/whiteboard\/\?hash=[a-f0-9]{32}$/i.test(url))
    normalized = url.toLowerCase();
  if (transport === 'vyandex' && /^https:\/\/docs\.yandex\.ru\/edit\/d\/[A-Za-z0-9_=-]{8,300}$/.test(url))
    normalized = url;
  if (transport === 'cupsonline' && cupsRoomUrl.test(url)) normalized = url;
  if (transport === 'mailru') {
    if (!/^https:\/\/cloud\.mail\.ru\/public\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/?$/.test(url))
      throw new ApiError(400, 'invalid_url', 'Нужна публичная ссылка на документ в cloud.mail.ru/public/');
    normalized = url.replace(/\/$/, '');
  }
  if (!normalized)
    throw new ApiError(
      400,
      'invalid_url',
      'Нужна прямая ссылка выбранного сервиса: встреча, доска или редактор документа',
    );
  return { transport: transport as TransportType, url: normalized, mode: mode as ExitMode };
}
export function validateCookies(text: string): string {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 48000 || text.includes('\0'))
    throw new ApiError(400, 'invalid_cookies', 'Нужны cookies Яндекса в формате Netscape');
  const lines: string[] = [];
  let session = false;
  for (let line of text.split(/\r?\n/)) {
    if (line.startsWith('#HttpOnly_')) line = line.slice(10);
    else if (!line.trim() || line.startsWith('#')) continue;
    const fields = line.split('\t');
    if (fields.length !== 7) throw new ApiError(400, 'invalid_cookies', 'Неверный формат cookies');
    const [domain, subdomains, path, secure, expires, name, value] = fields as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    if (
      !/^(\.)?(?:[a-z0-9-]+\.)*yandex\.(ru|com)$/.test(domain) ||
      !['TRUE', 'FALSE'].includes(subdomains) ||
      !path.startsWith('/') ||
      !['TRUE', 'FALSE'].includes(secure) ||
      !/^\d+$/.test(expires) ||
      !/^[A-Za-z0-9_-]+$/.test(name) ||
      !value ||
      /[\x00-\x1f\x7f]/.test(value)
    )
      throw new ApiError(400, 'invalid_cookies', 'Недопустимые cookies');
    if (name === 'Session_id' && ['.yandex.ru', 'yandex.ru', '.yandex.com', 'yandex.com'].includes(domain))
      session = true;
    lines.push(line);
  }
  if (!session) throw new ApiError(400, 'missing_session', 'В cookies нет сессии Яндекса');
  return '# Netscape HTTP Cookie File\n' + lines.join('\n') + '\n';
}
// OpenFlux v0.17.1 and v0.18.0 select their striped wire format from the packed list.
export function engineResource(value: NodeSettings): string {
  if (value.transport !== 'cupsonline') return value.url;
  const room = new URL(value.url).searchParams.get('room');
  if (!room || !cupsRoomUrl.test(value.url))
    throw new ApiError(400, 'invalid_url', 'Нужна ссылка на комнату Cups.online.');
  return Buffer.from(JSON.stringify({ v: 2, rooms: [room] })).toString('base64url');
}

export function configs(value: NodeSettings, id: string, max?: MaxCredentials) {
  if (value.transport === 'oneme') {
    const credentials = maxCredentials(max);
    return {
      server: `[Interface]\nRole = exit\nMode = ${value.mode}\nEncryptionKeyFile = current/channel.key\nCookieStore = cookies.json\nIPCSocket = /run/openflux-node-v2/${id}/ipc.sock\n\n[Transport "oneme"]\nToken = ${credentials.server_token}\nUID = ${credentials.server_uid}\n`,
      client: `[Interface]\nRole = client\nInbound = socks5\nSocks5 = 127.0.0.1:1080\nEncryptionKeyFile = channel.key\n\n[Transport "oneme"]\nToken = ${credentials.client_token}\nUID = ${credentials.server_uid}\n`,
    };
  }
  const url = engineResource(value);
  const context = value.transport === 'cupsonline' ? `SessionContext = ${value.url}\n` : '';
  const common = `EncryptionKeyFile = current/channel.key\nURL = ${url}\n`;
  const transport = `\n[Transport "${value.transport}"]\nURL = ${url}\n`;
  return {
    server: `[Interface]\nRole = exit\nMode = ${value.mode}\n${context}${common}${value.transport === 'mailru' ? 'RefusePeerLogin = yes\n' : ''}CookieStore = cookies.json\nIPCSocket = /run/openflux-node-v2/${id}/ipc.sock\n${transport}`,
    // Exported client profile runs in its own directory, with a separate local key file.
    client: `[Interface]\nRole = client\nInbound = socks5\nSocks5 = 127.0.0.1:1080\n${context}EncryptionKeyFile = channel.key\nURL = ${url}\n${transport}`,
  };
}
