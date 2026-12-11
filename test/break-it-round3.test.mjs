// Break-it round 3: one test per finding. Each failed on 1d8b2ee.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { setup, DATA } from './helpers.mjs';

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
  s.prs({ 5: 'feat-a' });
  assert.equal(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }).code, 0);
  for (const args of [['enter'], ['turn'], ['leave']]) {
    const r = s.run(['queue', ...args, '--pr', '5'], { cwd: b });
    assert.equal(r.code, args[0] === 'leave' ? 4 : 3, `${args[0]}: ${r.all}`);
    assert.match(r.all, /alpha/);
  }
  assert.equal(s.sql("SELECT pr FROM branches WHERE branch = 'feat-b'")[0].pr, null);
  assert.equal(s.sql("SELECT state FROM queue WHERE pr = 5")[0].state, 'turn');
});

test('R3-6: after a squash merge, a branch off main with the same file name but other content still fails', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  const c = s.worktree('feat-c');
  s.run(['session', 'start', 'alpha'], { cwd: a });
  s.run(['session', 'start', 'gamma'], { cwd: c });
  s.run(['take', 'migration'], { cwd: a });
  s.write('db/0002_users.sql', 'create table users(id int);\n', a); s.commit('a', a);
  s.write('db/0002_users.sql', 'drop table accounts;\n', c); s.commit('c', c);
  s.git(['merge', '--squash', 'feat-a']); s.commit('squash feat-a');
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [{ path: 'db/0002_users.sql' }] } });
  s.run(['queue', 'done', '--pr', '5', '--as', 'alpha']);
  s.git(['worktree', 'remove', '--force', a]); s.git(['branch', '-D', 'feat-a']);
  const r = s.run(['check'], { cwd: c });
  assert.equal(r.code, 4, r.all);
  assert.match(r.all, /alpha/);
});

test('R3-7: after a squash merge, the same decision line added at another place still fails', (t) => {
  const s = setup(t);
  s.write('DECISIONS.md', '# Decisions\n\nintro\n\n### D-1 · first\nbody1\nbody2\nbody3\nbody4\n'); s.commit('body');
  const a = s.worktree('feat-a');
  const c = s.worktree('feat-c');
  s.run(['session', 'start', 'alpha'], { cwd: a });
  s.run(['session', 'start', 'gamma'], { cwd: c });
  s.run(['take', 'decision'], { cwd: a });
  s.write('DECISIONS.md', '# Decisions\n\nintro\n\n### D-1 · first\nbody1\nbody2\nbody3\nbody4\n### D-2 · pick X\n', a); s.commit('a', a);
  s.write('DECISIONS.md', '# Decisions\n### D-2 · pick X\n\nintro\n\n### D-1 · first\nbody1\nbody2\nbody3\nbody4\n', c); s.commit('c', c);
  s.git(['merge', '--squash', 'feat-a']); s.commit('squash feat-a');
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [{ path: 'DECISIONS.md' }] } });
  s.run(['queue', 'done', '--pr', '5', '--as', 'alpha']);
  const r = s.run(['check'], { cwd: c });
  assert.equal(r.code, 4, r.all);
  assert.match(r.all, /alpha/);
});

// feat-a takes and adds D-2; feat-b is cut from feat-a; feat-a is squash-merged, queue done, deleted.
function stackedDecision(t) {
  const s = setup(t);
  const a = s.worktree('feat-a');
  s.run(['session', 'start', 'alpha'], { cwd: a });
  s.run(['take', 'decision'], { cwd: a });
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n### D-2 · a\n', a); s.commit('a', a);
  const b = join(s.base, 'wt-feat-b');
  s.git(['worktree', 'add', '-q', '-b', 'feat-b', b, 'feat-a']);
  s.run(['session', 'start', 'beta'], { cwd: b });
  s.git(['merge', '--squash', 'feat-a']); s.commit('squash feat-a');
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [{ path: 'DECISIONS.md' }] } });
  assert.equal(s.run(['queue', 'done', '--pr', '5', '--as', 'alpha']).code, 0);
  s.git(['worktree', 'remove', '--force', a]); s.git(['branch', '-D', 'feat-a']);
  return { s, b };
}

test('R3-8: a stacked branch that adds the next decision after a carried, landed one passes', (t) => {
  const { s, b } = stackedDecision(t);
  s.run(['take', 'decision'], { cwd: b });
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n### D-2 · a\n### D-3 · b\n', b); s.commit('b', b);
  const r = s.run(['check'], { cwd: b });
  assert.equal(r.code, 0, r.all);
});

test('R3-9: a stacked branch still passes after main lands another decision at the end of the file', (t) => {
  const { s, b } = stackedDecision(t);
  s.write('README.md', 'b\n', b); s.commit('b', b);
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n### D-2 · a\n### D-3 · other\n'); s.commit('D-3 on main');
  const r = s.run(['check'], { cwd: b });
  assert.equal(r.code, 0, r.all);
});

test('R3-10: a carried file edited on main after the stack was cut says to rebase', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  s.run(['session', 'start', 'alpha'], { cwd: a });
  s.run(['take', 'migration'], { cwd: a });
  s.write('db/0002_a.sql', 'select 2;\n', a); s.commit('a', a);
  const b = join(s.base, 'wt-feat-b');
  s.git(['worktree', 'add', '-q', '-b', 'feat-b', b, 'feat-a']);
  s.run(['session', 'start', 'beta'], { cwd: b });
  s.write('README.md', 'b\n', b); s.commit('b', b);
  s.write('db/0002_a.sql', 'select 22;\n', a); s.commit('a2', a);
  s.git(['merge', '--squash', 'feat-a']); s.commit('squash feat-a');
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [{ path: 'db/0002_a.sql' }] } });
  s.run(['queue', 'done', '--pr', '5', '--as', 'alpha']);
  s.git(['worktree', 'remove', '--force', a]); s.git(['branch', '-D', 'feat-a']);
  const r = s.run(['check'], { cwd: b });
  assert.equal(r.code, 4, r.all);
  assert.match(r.all, /rebase onto main/);
});

test('R3-11: a diff3 conflict style in git config does not break a stacked branch', (t) => {
  const { s, b } = stackedDecision(t);
  s.git(['config', 'merge.conflictStyle', 'diff3']);
  s.run(['take', 'decision'], { cwd: b });
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n### D-2 · a\n### D-3 · b\n', b); s.commit('b', b);
  const r = s.run(['check'], { cwd: b });
  assert.equal(r.code, 0, r.all);
});

test('R3-12: a carried decision line changed on main after the stack was cut says to rebase', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  s.run(['session', 'start', 'alpha'], { cwd: a });
  s.run(['take', 'decision'], { cwd: a });
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n### D-2 · a\n', a); s.commit('a', a);
  const b = join(s.base, 'wt-feat-b');
  s.git(['worktree', 'add', '-q', '-b', 'feat-b', b, 'feat-a']);
  s.run(['session', 'start', 'beta'], { cwd: b });
  s.write('README.md', 'b\n', b); s.commit('b', b);
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n### D-2 · a, revised\n', a); s.commit('a2', a);
  s.git(['merge', '--squash', 'feat-a']); s.commit('squash feat-a');
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [{ path: 'DECISIONS.md' }] } });
  s.run(['queue', 'done', '--pr', '5', '--as', 'alpha']);
  s.git(['worktree', 'remove', '--force', a]); s.git(['branch', '-D', 'feat-a']);
  const r = s.run(['check'], { cwd: b });
  assert.equal(r.code, 4, r.all);
  assert.match(r.all, /rebase onto main/);
});

test('R3-13: run-check stopped while waiting for the legacy lock never says it took the slot, and records no check', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'sstack-r3-13-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const lockDir = join(tmp, 'lock');
  const s = setup(t, { data: { ...DATA, check: { ...DATA.check, command: 'echo CHECK-RAN', legacyLock: lockDir } } });
  const holder = spawn('sleep', ['30']);
  t.after(() => holder.kill());
  mkdirSync(lockDir); writeFileSync(join(lockDir, 'pid'), `${holder.pid}\n`);
  const c = s.start(['run-check']);
  for (let i = 0; i < 50 && !/legacy lock/.test(c.output()); i++) await new Promise((r) => setTimeout(r, 100));
  c.kill('SIGTERM');
  const r = await c.done;
  assert.match(r.all, /Waiting for a check slot/);
  assert.doesNotMatch(r.all, /Took check slot/);
  assert.equal(s.sql('SELECT COUNT(*) AS n FROM checks')[0].n, 0);
});

test('R3-14: status passes with a session name it does not know', (t) => {
  const s = setup(t);
  const r = s.run(['status', '--as', 'nobody-by-this-name']);
  assert.equal(r.code, 0, r.all);
});
