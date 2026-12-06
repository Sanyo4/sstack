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

test('an older tool refuses to write to a newer schema and names the update', async (t) => {
  const { setup } = await import('./helpers.mjs');
  const s = setup(t);
  assert.equal(s.run(['session', 'start', 'a']).code, 0);
  s.sql("UPDATE meta SET value = '99' WHERE key = 'schema_version'");
  const r = s.run(['take', 'migration', '--session', 'a']);
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /schema 99; this sstack knows 1 and will not write to it\. Update S Stack/);
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM numbers WHERE source = 'taken'")[0].c, 0);
});
