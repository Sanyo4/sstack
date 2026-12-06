// Break-it round 3: one test per finding. Each failed on 1d8b2ee.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setup } from './helpers.mjs';

test('R3-1: a stacked branch passes after the branch it was built on is squash-merged and deleted', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  s.run(['session', 'start', 'alpha'], { cwd: a });
  s.run(['take', 'migration'], { cwd: a });
  s.write('db/0002_a.sql', 'select 2;\n', a);
  s.commit('a', a);
  const bpath = join(s.base, 'wt-feat-b');
  s.git(['worktree', 'add', '-q', '-b', 'feat-b', bpath, 'feat-a']);
  s.run(['session', 'start', 'beta'], { cwd: bpath });
  s.write('README.md', 'b\n', bpath);
  s.commit('b', bpath);
  s.git(['merge', '--squash', 'feat-a']);
  s.commit('squash feat-a');
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [{ path: 'db/0002_a.sql' }] } });
  assert.equal(s.run(['queue', 'done', '--pr', '5', '--as', 'alpha']).code, 0);
  s.git(['worktree', 'remove', '--force', a]);
  s.git(['branch', '-D', 'feat-a']);
  const r = s.run(['check'], { cwd: bpath });
  assert.equal(r.code, 0, r.all);
  // A branch off main that adds the same number under another name still fails.
  const c = s.worktree('feat-c');
  s.run(['session', 'start', 'gamma'], { cwd: c });
  s.write('db/0002_c.sql', 'select 3;\n', c);
  s.commit('c', c);
  assert.equal(s.run(['check'], { cwd: c }).code, 4);
});

test('R3-2: a number already on the default branch is landed: import and void refuse it', (t) => {
  const s = setup(t);
  s.run(['session', 'start', 'hub', '--hub']);
  const a = s.worktree('feat-a');
  s.run(['session', 'start', 'alpha'], { cwd: a });
  const imp = s.run(['number', 'import', 'migration', '1', '--for', 'alpha', '--as', 'hub']);
  assert.equal(imp.code, 3, imp.all);
  assert.match(imp.all, /0001 .*main/);
  const v = s.run(['number', 'void', 'migration', '1', '--as', 'hub']);
  assert.equal(v.code, 3, v.all);
  assert.deepEqual(s.sql("SELECT state FROM numbers WHERE kind = 'migration' AND n = 1").map((r) => r.state), ['landed']);
});

test('R3-3: session pause refuses a done session', (t) => {
  const s = setup(t);
  s.run(['session', 'start', 'alpha']);
  s.run(['session', 'done', '--as', 'alpha']);
  const p = s.run(['session', 'pause', '--as', 'alpha']);
  assert.equal(p.code, 4, p.all);
  assert.match(p.all, /sstack session start alpha/);
  assert.equal(s.run(['claim', 'client-page', '--as', 'alpha']).code, 4);
});

test('R3-4: a command for a push-registered session that was taken over says to run it again', (t) => {
  const s = setup(t);
  const x = s.worktree('feat-x');
  s.write('README.md', 'x\n', x);
  s.commit('x', x);
  assert.equal(s.run(['check'], { cwd: x }).code, 0); // registers session feat-x (auto)
  s.run(['session', 'start', 'alpha'], { cwd: x });
  const r = s.run(['claim', 'client-page', '--as', 'feat-x']);
  assert.equal(r.code, 4, r.all);
  assert.match(r.all, /taken over.*[Rr]un the command again/);
  assert.doesNotMatch(r.all, /session start feat-x/);
});

test('R3-5: a PR in the queue belongs to the session that entered it', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  s.run(['session', 'start', 'alpha'], { cwd: a });
  s.run(['session', 'start', 'beta'], { cwd: b });
  assert.equal(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }).code, 0);
  for (const args of [['enter'], ['turn'], ['leave']]) {
    const r = s.run(['queue', ...args, '--pr', '5'], { cwd: b });
    assert.equal(r.code, args[0] === 'leave' ? 4 : 3, `${args[0]}: ${r.all}`);
    assert.match(r.all, /alpha/);
  }
  assert.equal(s.sql("SELECT pr FROM branches WHERE branch = 'feat-b'")[0].pr, null);
  assert.equal(s.sql("SELECT state FROM queue WHERE pr = 5")[0].state, 'turn');
});
