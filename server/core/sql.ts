import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

/*
 * Typed reads over node:sqlite. The row type is stated once, at the query, instead of a cast
 * at every call site. node:sqlite returns objects without a prototype; these helpers return
 * plain copies, so rows compare, spread and serialize like any other object.
 *
 * The types are not checked at run time: they must match the columns the query selects.
 */

/** The first row of a query, or undefined. */
export function one<T extends object>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | undefined {
  const row = db.prepare(sql).get(...params);
  return row ? ({ ...row } as T) : undefined;
}

/** Every row of a query. */
export function all<T extends object>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return db
    .prepare(sql)
    .all(...params)
    .map((row) => ({ ...row }) as T);
}

/** Whether a query returns any row. */
export function exists(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): boolean {
  return db.prepare(sql).get(...params) !== undefined;
}
