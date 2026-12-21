import { ApiError } from '../core/errors.js';

export const SESSION_COOKIE = 'ofp_v2_session';

/** The session token from a Cookie header; undefined unless exactly one well-formed value is present. */
export function sessionCookie(cookie = ''): string | undefined {
  const values = cookie
    .split(';')
    .map((v) => v.trim())
    .filter((v) => v.startsWith(SESSION_COOKIE + '='));
  if (values.length !== 1) return undefined;
  const value = values[0]!.slice(SESSION_COOKIE.length + 1);
  return /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

/** Set-Cookie value that stores a session token, or clears it when `token` is null. */
export function sessionHeader(token: string | null, maxAge: number, secure: boolean): string {
  return (
    `${SESSION_COOKIE}=${token ?? ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? maxAge : 0}` +
    (secure ? '; Secure' : '')
  );
}

/** Rejects UTF-8 passwords over 1024 bytes; the schema can only limit characters. */
export function checkPasswordBytes(...values: string[]) {
  if (values.some((value) => Buffer.byteLength(value) > 1024))
    throw new ApiError(400, 'invalid_request', 'Пароль слишком длинный');
}
