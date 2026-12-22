import { randomUUID } from 'node:crypto';
import { decode, encode, ExtensionCodec } from '@msgpack/msgpack';
import { decompressBlock } from 'lz4js';
import WebSocket, { type RawData } from 'ws';
import { ApiError } from './errors.js';
import type { MaxProfile } from './account-profiles.js';

const endpoint = 'wss://api.oneme.ru/websocket';
const browser = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const maxDecoded = 8 * 1024 * 1024;
const codec = new ExtensionCodec();
codec.register({ type: 1, encode: () => null, decode: (bytes) => decode(bytes, { useBigInt64: true }) });

type Payload = Record<string, unknown>;
type Packet = { command: number; sequence: number; opcode: number; payload: Payload };

export function maxPhone(phone: string) {
  const digits = phone.replace(/[\s()-]/g, '');
  if (!/^\+[1-9]\d{9,14}$/.test(digits))
    throw new ApiError(400, 'invalid_max_phone', 'Укажите телефон с кодом страны, например +79991234567');
  return digits;
}

export function maxCode(code: string) {
  if (!/^\d{4,8}$/.test(code.trim())) throw new ApiError(400, 'invalid_max_code', 'Укажите код из сообщения MAX');
  return code.trim();
}

export function decodeMaxPacket(data: Buffer): Packet {
  if (data.length < 10 || data[0] !== 10 || data.length !== 10 + data.readUIntBE(7, 3))
    throw new Error('Invalid MAX frame');
  const multiplier = data[6]!;
  const body = data.subarray(10);
  if (body.length * (multiplier || 1) > maxDecoded) throw new Error('MAX frame too large');
  let bytes: Uint8Array = body;
  if (multiplier) {
    const expanded = new Uint8Array(body.length * multiplier);
    const size = decompressBlock(body, expanded, 0, body.length, 0);
    if (size <= 0 || size > expanded.length) throw new Error('Invalid MAX compression');
    bytes = expanded.subarray(0, size);
  }
  const decoded = bytes.length ? decode(bytes, { extensionCodec: codec, useBigInt64: true }) : {};
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('Invalid MAX payload');
  return {
    command: data[1]!,
    sequence: data.readUInt16BE(2),
    opcode: data.readUInt16BE(4),
    payload: decoded as Payload,
  };
}

export function encodeMaxPacket(sequence: number, opcode: number, payload: Payload) {
  const body = Buffer.from(encode(payload));
  const frame = Buffer.allocUnsafe(10 + body.length);
  frame[0] = 10;
  frame[1] = 0;
  frame.writeUInt16BE(sequence, 2);
  frame.writeUInt16BE(opcode, 4);
  frame[6] = 0;
  frame.writeUIntBE(body.length, 7, 3);
  body.copy(frame, 10);
  return frame;
}

function field(value: unknown): Payload {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Payload) : {};
}

export function maxProfileFromLogin(auth: Payload, login: Payload): MaxProfile {
  const updatedToken = field(field(login.tokenAttrs).LOGIN).token;
  const token = typeof updatedToken === 'string' ? updatedToken : field(field(auth.tokenAttrs).LOGIN).token;
  const id = field(field(login.profile).contact).id;
  const viewer_id = typeof id === 'bigint' || typeof id === 'number' ? String(id) : id;
  if (
    typeof token !== 'string' ||
    !/^[A-Za-z0-9_-]{100,4000}$/.test(token) ||
    typeof viewer_id !== 'string' ||
    !/^[1-9]\d{0,18}$/.test(viewer_id) ||
    BigInt(viewer_id) > 9223372036854775807n
  )
    throw new ApiError(502, 'max_login_incomplete', 'MAX не вернул токен или viewerId. Повторите вход');
  return { token, viewer_id };
}

class MaxSocket {
  private sequence = 0;
  private pending = new Map<
    number,
    { opcode: number; resolve: (value: Payload) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private constructor(private socket: WebSocket) {
    socket.on('message', (raw: RawData) => this.onMessage(raw));
    socket.on('close', () => this.fail());
    socket.on('error', () => this.fail());
  }

  static async connect(url: string) {
    const socket = new WebSocket(url, {
      origin: 'https://web.max.ru',
      headers: { 'User-Agent': browser },
      handshakeTimeout: 10000,
      maxPayload: 1024 * 1024,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('MAX closed connection')));
      });
      const client = new MaxSocket(socket);
      await client.invoke(6, {
        userAgent: {
          deviceType: 'WEB',
          locale: 'ru',
          deviceLocale: 'ru',
          osVersion: 'Linux',
          deviceName: 'Chrome',
          headerUserAgent: browser,
          appVersion: '26.11.9',
          screen: '1080x1920 1.0x',
          timezone: 'Europe/Moscow',
        },
        deviceId: randomUUID(),
      });
      return client;
    } catch {
      socket.terminate();
      throw new ApiError(503, 'max_unavailable', 'Не удалось подключиться к MAX. Повторите попытку позже');
    }
  }

  invoke(opcode: number, payload: Payload): Promise<Payload> {
    if (this.socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new ApiError(503, 'max_disconnected', 'Соединение с MAX прервано. Запросите код заново'));
    const sequence = this.sequence++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(sequence);
        reject(new ApiError(504, 'max_timeout', 'MAX не ответил. Повторите попытку'));
      }, 15000);
      this.pending.set(sequence, { opcode, resolve, reject, timer });
      this.socket.send(encodeMaxPacket(sequence, opcode, payload), (error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(sequence);
          reject(new ApiError(503, 'max_disconnected', 'Соединение с MAX прервано. Запросите код заново'));
        }
      });
    });
  }

  private onMessage(raw: RawData) {
    let packet: Packet;
    try {
      packet = decodeMaxPacket(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
    } catch {
      this.close();
      return;
    }
    const pending = this.pending.get(packet.sequence);
    if (!pending || packet.command === 0) return;
    if (pending.opcode !== packet.opcode || (packet.command !== 1 && packet.command !== 3)) {
      this.close();
      return;
    }
    this.pending.delete(packet.sequence);
    clearTimeout(pending.timer);
    if (packet.command === 3 || packet.payload.error) {
      const code = field(packet.payload.error).code ?? packet.payload.code;
      pending.reject(
        new ApiError(
          400,
          'max_rejected',
          packet.opcode === 18
            ? 'Неверный или просроченный код MAX'
            : packet.opcode === 17
              ? 'MAX отклонил запрос кода'
              : `MAX отклонил вход${typeof code === 'number' ? ` (${code})` : ''}`,
        ),
      );
    } else if (packet.command === 1) pending.resolve(packet.payload);
  }

  private fail() {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ApiError(503, 'max_disconnected', 'Соединение с MAX прервано. Запросите код заново'));
    }
    this.pending.clear();
  }

  close() {
    this.fail();
    this.socket.terminate();
  }
}

interface Attempt {
  owner: string;
  id: string;
  token: string;
  socket: MaxSocket;
  expires: number;
  timer: NodeJS.Timeout;
  verifying: boolean;
}

export class MaxLogin {
  private attempts = new Map<string, Attempt>();
  private starting = new Set<string>();
  private sentAt = new Map<string, number>();
  constructor(private url = endpoint) {}

  async logout(profile: MaxProfile, onRotation: (updated: MaxProfile) => void) {
    const socket = await MaxSocket.connect(this.url);
    try {
      // Resume the saved session without requesting a code or syncing chat history.
      const login = await socket.invoke(19, {
        interactive: false,
        token: profile.token,
        chatsSync: 0,
        contactsSync: 0,
        presenceSync: 0,
        draftsSync: 0,
        chatsCount: 0,
      });
      const current = maxProfileFromLogin({ tokenAttrs: { LOGIN: profile } }, login);
      if (profile.viewer_id && current.viewer_id !== profile.viewer_id) throw new Error('Unexpected MAX account');
      if (current.token !== profile.token) onRotation(current);
      // LOGOUT only affects the session authenticated on this connection.
      await socket.invoke(20, {});
    } finally {
      socket.close();
    }
  }

  async start(owner: string, account: string, phone: string) {
    const normalized = maxPhone(phone);
    if (this.starting.has(account)) throw new ApiError(409, 'max_login_busy', 'Запрос кода уже выполняется');
    if (Date.now() - (this.sentAt.get(account) ?? 0) < 30000)
      throw new ApiError(429, 'max_code_cooldown', 'Подождите 30 секунд перед повторным запросом кода');
    this.cancel(account);
    this.starting.add(account);
    let socket: MaxSocket | undefined;
    try {
      socket = await MaxSocket.connect(this.url);
      let response: Payload;
      try {
        response = await socket.invoke(17, { phone: normalized, type: 'START_AUTH', language: 'ru' });
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'max_rejected') throw error;
        socket.close();
        return { stage: 'captcha_required' as const, phone: normalized };
      }
      if (typeof response.token !== 'string' || !response.token)
        throw new ApiError(502, 'max_login_incomplete', 'MAX не вернул данные для подтверждения. Повторите попытку');
      const id = randomUUID();
      const timer = setTimeout(() => {
        if (this.attempts.get(account)?.id === id) this.cancel(account);
      }, 300000);
      timer.unref();
      this.attempts.set(account, {
        owner,
        id,
        token: response.token,
        socket,
        expires: Date.now() + 300000,
        timer,
        verifying: false,
      });
      this.sentAt.set(account, Date.now());
      return { stage: 'code' as const, attempt: id, phone: normalized };
    } catch (error) {
      socket?.close();
      throw error;
    } finally {
      this.starting.delete(account);
    }
  }

  private getAttempt(owner: string, account: string, id: string) {
    const attempt = this.attempts.get(account);
    if (!attempt || attempt.owner !== owner || attempt.id !== id || attempt.expires < Date.now()) {
      if (attempt?.expires && attempt.expires < Date.now()) this.cancel(account);
      throw new ApiError(409, 'max_login_expired', 'Запрос кода истёк. Запросите новый код');
    }
    return attempt;
  }

  async confirm(owner: string, account: string, id: string, code: string): Promise<MaxProfile> {
    const attempt = this.getAttempt(owner, account, id);
    if (attempt.verifying) throw new ApiError(409, 'max_login_busy', 'Проверка кода уже выполняется');
    attempt.verifying = true;
    try {
      const response = await attempt.socket.invoke(18, {
        token: attempt.token,
        verifyCode: maxCode(code),
        authTokenType: 'CHECK_CODE',
      });
      if (response.passwordChallenge) {
        this.cancel(account);
        throw new ApiError(409, 'max_password_required', 'Для этого аккаунта MAX нужен дополнительный пароль');
      }
      const token = field(field(response.tokenAttrs).LOGIN).token;
      if (typeof token !== 'string')
        throw new ApiError(502, 'max_login_incomplete', 'MAX не вернул токен. Повторите вход');
      try {
        const login = await attempt.socket.invoke(19, {
          interactive: true,
          token,
          chatsSync: 0,
          contactsSync: 0,
          presenceSync: 0,
          draftsSync: 0,
          chatsCount: 40,
        });
        return maxProfileFromLogin(response, login);
      } finally {
        this.cancel(account);
      }
    } finally {
      attempt.verifying = false;
    }
  }

  cancel(account: string) {
    const attempt = this.attempts.get(account);
    if (attempt) {
      clearTimeout(attempt.timer);
      attempt.socket.close();
    }
    this.attempts.delete(account);
  }

  cancelOwner(owner: string) {
    for (const [account, attempt] of this.attempts) if (attempt.owner === owner) this.cancel(account);
  }

  close() {
    for (const account of this.attempts.keys()) this.cancel(account);
  }
}
