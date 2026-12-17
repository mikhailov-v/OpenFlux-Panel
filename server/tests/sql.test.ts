import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { all, exists, one } from '../core/sql.js';

test('typed reads return plain rows, undefined or a boolean', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE t(id TEXT, n INTEGER); INSERT INTO t VALUES ('a',1),('b',2)");
  const row = one<{ id: string; n: number }>(db, 'SELECT * FROM t WHERE id=?', 'b');
  // Plain objects: deepStrictEqual also compares prototypes, which node:sqlite leaves out.
  assert.deepEqual(row, { id: 'b', n: 2 });
  assert.equal(Object.getPrototypeOf(row), Object.prototype);
  assert.equal(one(db, 'SELECT * FROM t WHERE id=?', 'z'), undefined);
  assert.deepEqual(all<{ id: string }>(db, 'SELECT id FROM t ORDER BY id'), [{ id: 'a' }, { id: 'b' }]);
  assert.deepEqual(all(db, 'SELECT * FROM t WHERE n>?', 5), []);
  assert.equal(exists(db, 'SELECT 1 FROM t WHERE n=?', 1), true);
  assert.equal(exists(db, 'SELECT 1 FROM t WHERE n=?', 3), false);
  db.close();
});
