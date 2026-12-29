/*
 * Reading JSON from outside services and helper processes without `any`. A response is `unknown`
 * until its fields are checked; these helpers read a field as the type the caller needs, or
 * undefined. A missing object reads as an empty one, so `obj(a).b` behaves like `a?.b`.
 */

/** An object from parsed JSON whose fields are not checked yet. */
export type JsonObject = { readonly [key: string]: unknown };

/** The value as an object, or an empty object for anything else (null, arrays, scalars). */
export function obj(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
}

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

export function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** An ID that services send either as a number or as a string. */
export function idText(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/** Parses JSON written by the panel itself (job payloads, state files); its shape is known. */
export function parseOwn<T>(text: string): T {
  return JSON.parse(text) as T;
}

/** Parses JSON from outside; the result must be checked before use. */
export function parseOutside(text: string): unknown {
  return JSON.parse(text);
}
