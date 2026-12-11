import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

test('serial queue: enter, wait blocks until the turn, order puts one PR after another, leave hands the turn on', async (t) => {
  const s = setup(t, { queue: 'serial' });
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  const c = s.worktree('feat-c');
  for (const [name, wt] of [['alpha', a], ['beta', b], ['gamma', c]]) assert.equal(s.run(['session', 'start', name], { cwd: wt }).code, 0);
  s.prs({ 1: 'feat-a', 2: 'feat-b', 3: 'feat-c' });
  assert.equal(s.run(['session', 'start', 'hub', '--hub']).code, 0);
  assert.match(s.run(['queue', 'enter', '--pr', '1'], { cwd: a }).out, /It is your turn/);
  assert.match(s.run(['queue', 'enter', '--pr', '2'], { cwd: b }).out, /Waiting\. Turn: PR #1\. Ahead of you: 0/);
  assert.equal(s.run(['queue', 'enter', '--pr', '3'], { cwd: c }).code, 0);
  // The hub puts PR 2 after PR 3.
  assert.equal(s.run(['queue', 'order', '--pr', '2', '--after', '3'], { extraEnv: { SSTACK_SESSION: 'hub' } }).code, 0);
  const wait3 = s.start(['queue', 'wait', '--pr', '3'], { cwd: c });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(wait3.exitCode, null, 'queue wait returned before its turn');
  assert.equal(s.run(['queue', 'leave', '--pr', '1'], { cwd: a }).code, 0);
  const r3 = await wait3.done;
  assert.equal(r3.code, 0, r3.all);
  assert.match(r3.out, /PR #3: it is your turn/);
  assert.equal(s.run(['queue', 'turn', '--pr', '2'], { cwd: b }).code, 3);
  assert.equal(s.run(['queue', 'leave', '--pr', '3'], { cwd: c }).code, 0);
  assert.equal(s.run(['queue', 'turn', '--pr', '2'], { cwd: b }).code, 0);
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM queue WHERE state = 'turn'")[0].c, 1);
});

test('serial queue: many sessions entering at once still give exactly one turn', async (t) => {
  const s = setup(t, { queue: 'serial' });
  const wts = [];
  for (let i = 1; i <= 6; i++) {
    const wt = s.worktree(`q${i}`);
    wts.push(wt);
    assert.equal(s.run(['session', 'start', `q${i}`], { cwd: wt }).code, 0);
    s.prs({ [10 + i - 1]: `q${i}` });
  }
  const rs = await Promise.all(wts.map((wt, i) => s.start(['queue', 'enter', '--pr', String(10 + i)], { cwd: wt }).done));
  for (const r of rs) assert.equal(r.code, 0, r.all);
  assert.equal(rs.filter((r) => /It is your turn/.test(r.out)).length, 1);
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM queue WHERE state = 'turn'")[0].c, 1);
});

test('grant lets a second session hold a one area; release gives it back; many areas never fail', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  assert.equal(s.run(['session', 'start', 'alpha'], { cwd: a }).code, 0);
  assert.equal(s.run(['session', 'start', 'beta'], { cwd: b }).code, 0);
  assert.equal(s.run(['session', 'start', 'hub', '--hub']).code, 0);
  assert.equal(s.run(['claim', 'client-page'], { cwd: a }).code, 0);
  assert.equal(s.run(['claim', 'client-page'], { cwd: b }).code, 3);
  const g = s.run(['grant', 'client-page', '--to', 'beta', '--note', 'alpha merges first'], { extraEnv: { SSTACK_SESSION: 'hub' } });
  assert.equal(g.code, 0, g.all);
  assert.equal(s.run(['claim', 'client-page'], { cwd: b }).code, 0);
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM claims WHERE released_at IS NULL')[0].c, 2);
  assert.match(s.run(['release', '--all'], { cwd: a }).out, /Released client-page from alpha/);
  assert.equal(s.run(['claim', 'pnpm-lock.yaml'], { cwd: a }).code, 0);
  const r = s.run(['claim', 'lockfile'], { cwd: b });
  assert.equal(r.code, 0);
  assert.match(r.out, /lockfile: also held by alpha\. Regenerate with pnpm install\./);
});
