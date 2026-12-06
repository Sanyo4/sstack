import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { run, tx, all } from '../lib/db.mjs';

test('a write outside a BEGIN IMMEDIATE transaction is refused; inside one it goes through', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE t(x INT)');
  assert.throws(() => run(db, 'INSERT INTO t VALUES (1)'), /write outside a transaction/);
  tx(db, () => run(db, 'INSERT INTO t VALUES (2)'));
  assert.throws(() => tx(db, () => { run(db, 'INSERT INTO t VALUES (3)'); throw new Error('boom'); }), /boom/);
  assert.deepEqual(all(db, 'SELECT x FROM t').map((r) => r.x), [2]);
});
