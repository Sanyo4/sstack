// The invariant under load: at most one holder, and every loser told who holds it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, waitFor } from './helpers.mjs';

test('8 processes take 160 numbers with no duplicate', async (t) => {
  const s = setup(t);
  for (let i = 1; i <= 8; i++) assert.equal(s.run(['session', 'start', `p${i}`]).code, 0);
  const worker = async (i) => {
    const got = [];
    for (let k = 0; k < 20; k++) {
      const r = await s.start(['take', 'migration', '--session', `p${i}`]).done;
      assert.equal(r.code, 0, r.all);
      got.push(r.out.trim());
    }
    return got;
  };
  const all = (await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(worker))).flat();
  const unique = new Set(all);
  console.log(`numbers race: ${all.length} taken, ${unique.size} unique, first ${[...unique].sort()[0]}, last ${[...unique].sort().at(-1)}`);
  assert.equal(all.length, 160);
  assert.equal(unique.size, 160);
  // The floor from init is 0001, so the numbers are exactly 0002..0161.
  assert.deepEqual([...unique].sort(), Array.from({ length: 160 }, (_, i) => String(i + 2).padStart(4, '0')));
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM numbers WHERE kind = 'migration' AND source = 'taken'")[0].c, 160);
});

test('6 processes claim one area: 1 wins, 5 exit 3 naming the holder', async (t) => {
  const s = setup(t);
  const wts = [];
  for (let i = 1; i <= 6; i++) {
    const wt = s.worktree(`c${i}`);
    wts.push(wt);
    assert.equal(s.run(['session', 'start', `c${i}`], { cwd: wt }).code, 0);
  }
  const results = await Promise.all(wts.map((wt, i) => s.start(['claim', 'client-page', '--session', `c${i + 1}`], { cwd: wt }).done));
  const winners = results.filter((r) => r.code === 0);
  const losers = results.filter((r) => r.code === 3);
  assert.equal(winners.length, 1, results.map((r) => r.all).join('\n'));
  assert.equal(losers.length, 5);
  const holder = s.sql("SELECT s.name FROM claims c JOIN sessions s ON s.id = c.session_id WHERE c.area = 'client-page' AND c.released_at IS NULL")[0].name;
  console.log(`claim race: winner ${holder}: ${winners[0].out.trim()}`);
  for (const r of losers) {
    assert.match(r.err, new RegExp(`client-page is held by ${holder}\\b`));
    assert.match(r.err, /Nothing was claimed\./);
  }
  console.log(`claim race: loser says: ${losers[0].err.split('\n')[0]}`);
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM claims WHERE area = 'client-page' AND released_at IS NULL")[0].c, 1);
});

test('kill -9 during a write leaves no partial row and integrity_check is ok', async (t) => {
  const s = setup(t);
  assert.equal(s.run(['session', 'start', 'k']).code, 0);
  const marker = join(s.base, 'held');
  const child = s.start(['take', 'migration', '--session', 'k'], { extraEnv: { SSTACK_TEST_HOLD_TX: 'take', SSTACK_TEST_HOLD_MARKER: marker } });
  assert.ok(await waitFor(() => existsSync(marker)), 'the write never reached its hold point');
  assert.equal(Number(readFileSync(marker, 'utf8')), child.pid);
  process.kill(child.pid, 'SIGKILL');
  const r = await child.done;
  assert.equal(r.signal, 'SIGKILL');
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM numbers WHERE source = 'taken'")[0].c, 0);
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM events WHERE command = 'take'")[0].c, 0);
  assert.deepEqual(s.sql('PRAGMA integrity_check').map((x) => x.integrity_check), ['ok']);
  // The lock is gone with the process: the next write goes through.
  const next = s.run(['take', 'migration', '--session', 'k']);
  assert.equal(next.code, 0, next.all);
  assert.equal(next.out.trim(), '0002');
});
