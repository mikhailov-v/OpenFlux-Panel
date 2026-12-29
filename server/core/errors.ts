import { EngineError } from './engine.js';
import { engineErrorMessages } from '../../shared/engine-errors.js';

/** A failure the client may see: HTTP status, stable code and a message in Russian. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * What the client may learn about a failure: API errors as they are, engine failures by their
 * code and text, anything else as a fixed message. Raw messages of other errors never leave.
 */
export function toPublicError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof EngineError) return new ApiError(409, error.code, engineErrorMessages[error.code]);
  return new ApiError(500, 'operation_failed', 'Не удалось выполнить запрос');
}
