import { pino, type Logger } from 'pino';

/**
 * Structured JSON log on stdout; systemd stores it in the journal
 * (`journalctl -u openflux-panel-v2 -o cat`). Used by the HTTP process and the worker.
 *
 * Never pass passwords, cookies, tokens, keys or request bodies. The redaction list
 * is only a safety net for common field names.
 */
export const log: Logger = pino({
  level: process.env.PANEL_LOG_LEVEL ?? 'info',
  base: { service: 'openflux-panel' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'password',
      'current_password',
      'new_password',
      'cookies',
      'token',
      'key',
      'secret',
      '*.password',
      '*.cookies',
      '*.token',
      '*.key',
      '*.secret',
      'req.headers.cookie',
      'req.headers["x-csrf-token"]',
    ],
    censor: '[redacted]',
  },
});

/**
 * What kind of failure an error is, without its text: messages of child processes carry their
 * output, and network errors carry URLs with query parameters. For causes that are expected
 * often enough (a stopped core, no network) that the error itself is not worth reporting.
 */
export function errorKind(error: unknown): Record<string, string | number> {
  if (!(error instanceof Error)) return { type: typeof error };
  const kind: Record<string, string | number> = { type: error.name };
  const { code, signal } = error as { code?: unknown; signal?: unknown };
  const cause = (error as { cause?: { code?: unknown } }).cause;
  if (typeof code === 'string' || typeof code === 'number') kind.code = code;
  else if (typeof cause?.code === 'string') kind.code = cause.code;
  if (typeof signal === 'string') kind.signal = signal;
  return kind;
}
