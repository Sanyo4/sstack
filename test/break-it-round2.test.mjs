// Break-it round 2: one test per finding, named after it. Each failed on b4f3cca before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, waitFor, DATA } from './helpers.mjs';

const holders = (s, area) => s.sql('SELECT s.name FROM claims c JOIN sessions s ON s.id = c.session_id WHERE c.area = ? AND c.released_at IS NULL ORDER BY c.id', area).map((r) => r.name);
const ZEROS = '0000000000000000000000000000000000000000';
const ok = (r) => assert.equal(r.code, 0, r.all);

// A worktree for a new branch made from another branch.
function stacked(s, branch, from) {
  const path = join(s.base, `wt-${branch}`);
  s.git(['worktree', 'add', '-q', '-b', branch, path, from]);
  return path;
}

test('O1: a branch stacked on another branch carries its number and passes; a branch off main that reuses it fails', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  assert.equal(s.run(['take', 'migration'], { cwd: a }).out.trim(), '0002');
  s.write('db/0002_a.sql', 'select 2;\n', a);
  s.commit('a', a);
  // The same session, and another session, each on a branch made from feat-a.
  for (const [branch, session] of [['feat-b', 'alpha'], ['feat-c', 'beta']]) {
    const wt = stacked(s, branch, 'feat-a');
    ok(s.run(['session', 'start', session], { cwd: wt }));
    s.write('README.md', `${branch}\n`, wt);
    s.commit(branch, wt);
    ok(s.run(['check'], { cwd: wt }));
  }
  // feat-a moves on after feat-b was made: feat-b still carries 0002.
  s.write('README.md', 'a2\n', a);
  s.commit('a moves on', a);
  ok(s.run(['check'], { cwd: join(s.base, 'wt-feat-b') }));
  const d = s.worktree('feat-d');
  ok(s.run(['session', 'start', 'gamma'], { cwd: d }));
  s.write('db/0002_d.sql', 'select 9;\n', d);
  s.commit('d reuses 0002', d);
  const r = s.run(['check'], { cwd: d });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /0002 .*feat-a/);
});

test('O2: editing an existing decision heading adds no number and passes', (t) => {
  const s = setup(t);
  const x = s.worktree('feat-x');
  ok(s.run(['session', 'start', 'alpha'], { cwd: x }));
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first (superseded by D-2)\n', x);
  s.commit('mark D-1 superseded', x);
  ok(s.run(['check'], { cwd: x }));
});

test('O3: a state file made before sessions.auto keeps the push-registered mark, so session start takes the branch over', (t) => {
  const s = setup(t);
  const x = s.worktree('feat-x');
  s.write('README.md', 'x\n', x);
  s.commit('x', x);
  ok(s.run(['check'], { cwd: x }));
  s.sql('ALTER TABLE sessions DROP COLUMN auto'); // the old schema
  const r = s.run(['session', 'start', 'alpha'], { cwd: x });
  assert.equal(r.code, 0, r.all);
  assert.equal(s.sql("SELECT s.name FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = 'feat-x'")[0].name, 'alpha');
});

test('N1: session start on a push-registered branch moves its merge-queue place too', (t) => {
  const s = setup(t, { queue: 'serial' });
  const x = s.worktree('feat-x');
  const b = s.worktree('feat-b');
  s.write('README.md', 'x\n', x);
  s.commit('x', x);
  ok(s.run(['check'], { cwd: x }));
  s.prs({ 5: 'feat-x', 6: 'feat-b' });
  ok(s.run(['queue', 'enter', '--pr', '5'], { cwd: x }));
  ok(s.run(['session', 'start', 'alpha'], { cwd: x }));
  ok(s.run(['session', 'start', 'beta'], { cwd: b }));
  ok(s.run(['queue', 'enter', '--pr', '6'], { cwd: b }));
  let r = s.run(['queue', 'turn', '--pr', '6'], { cwd: b });
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /PR #5 has the turn \(session alpha,/);
  r = s.run(['session', 'done', '--as', 'alpha']);
  ok(r);
  assert.match(r.out, /left 1 queue places/);
  ok(s.run(['queue', 'turn', '--pr', '6'], { cwd: b }));
  assert.equal(s.sql("SELECT state FROM sessions WHERE name = 'feat-x'")[0].state, 'done');
});

test('N2: a push of two branches claims nothing when the second clashes', (t) => {
  const data = { ...DATA, areas: { ...DATA.areas, 'job-page': { mode: 'one', paths: ['app/jobs/**'] } } };
  const s = setup(t, { data });
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  ok(s.run(['session', 'start', 'alpha'], { cwd: b }));
  ok(s.run(['session', 'start', 'gamma']));
  ok(s.run(['claim', 'client-page', '--as', 'gamma']));
  s.write('app/jobs/page.tsx', 'export default 1;\n', a);
  const shaA = s.commit('a edits the job page', a);
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', b);
  const shaB = s.commit('b edits the client page', b);
  const r = s.run(['check', '--push'], { cwd: a, input: `refs/heads/feat-a ${shaA} refs/heads/feat-a ${ZEROS}\nrefs/heads/feat-b ${shaB} refs/heads/feat-b ${ZEROS}\n` });
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /client-page is held by gamma/);
  assert.deepEqual(holders(s, 'job-page'), [], 'feat-a claimed job-page in a push that failed');
});

test('N3: a merged branch takes no new claim, and a rival takes an area held on a merged branch or by a done session', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  ok(s.run(['session', 'start', 'beta'], { cwd: b }));
  ok(s.run(['claim', 'client-page'], { cwd: a }));
  s.prs({ 5: 'feat-a' });
  ok(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }));
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [] } });
  ok(s.run(['queue', 'done', '--pr', '5'], { cwd: a }));
  let r = s.run(['claim', 'client-page'], { cwd: a });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /feat-a is merged.*new branch/s);
  assert.deepEqual(holders(s, 'client-page'), []);
  // State written before this fix: a live claim on the merged branch.
  const ids = (q) => s.sql(q)[0].id;
  s.sql("INSERT INTO claims(repo_id, area, mode, branch_id, session_id, taken_at) VALUES (1, 'client-page', 'one', ?, ?, ?)",
    ids("SELECT id FROM branches WHERE branch = 'feat-a'"), ids("SELECT id FROM sessions WHERE name = 'alpha'"), new Date().toISOString());
  r = s.run(['claim', 'client-page'], { cwd: b });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(holders(s, 'client-page'), ['beta']);
  // A done session that still holds a claim with no branch.
  ok(s.run(['release', 'client-page'], { cwd: b }));
  ok(s.run(['session', 'start', 'gamma']));
  ok(s.run(['claim', 'client-page', '--as', 'gamma']));
  s.sql("UPDATE sessions SET state = 'done' WHERE name = 'gamma'");
  r = s.run(['claim', 'client-page'], { cwd: b });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(holders(s, 'client-page'), ['beta']);
});

test('N4: sstack check refuses a done session, so the area stays free for the next claim', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  ok(s.run(['session', 'start', 'beta'], { cwd: b }));
  ok(s.run(['session', 'done'], { cwd: a }));
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', a);
  s.commit('alpha edits after done', a);
  const r = s.run(['check'], { cwd: a });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /sstack session start alpha/);
  assert.deepEqual(holders(s, 'client-page'), []);
  ok(s.run(['claim', 'client-page'], { cwd: b }));
  assert.deepEqual(holders(s, 'client-page'), ['beta']);
});

test('N5: one decision line written twice on a branch fails N2', (t) => {
  const s = setup(t);
  const b = s.worktree('feat-b');
  ok(s.run(['session', 'start', 'beta'], { cwd: b }));
  assert.equal(s.run(['take', 'decision'], { cwd: b }).out.trim(), 'D-2');
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n### D-2 · same\n### D-2 · same\n', b);
  s.commit('D-2 twice', b);
  const r = s.run(['check'], { cwd: b });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /N2 D-2 .*### D-2 · same.*### D-2 · same/);
});

test('N6: a check stopped at its deadline records a failure, whatever the command returns', (t) => {
  const s = setup(t, { data: { ...DATA, check: { command: "trap 'exit 0' TERM; sleep 10", timeoutMinutes: 0.01 } } });
  const r = s.run(['run-check'], { extraEnv: { SSTACK_KILL_GRACE_MS: '500' } });
  assert.equal(r.code, 124, r.all);
  assert.equal(s.run(['check-result']).code, 4);
});

test('N7: queue enter from main binds the PR\'s head branch, and a merge outside queue done releases and lands', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  ok(s.run(['claim', 'client-page'], { cwd: a }));
  assert.equal(s.run(['take', 'migration'], { cwd: a }).out.trim(), '0002');
  s.prs({ 5: 'feat-a' });
  ok(s.run(['queue', 'enter', '--pr', '5', '--as', 'alpha']));
  assert.equal(s.sql('SELECT b.branch FROM queue q JOIN branches b ON b.id = q.branch_id WHERE q.pr = 5')[0]?.branch, 'feat-a');
  s.sql('UPDATE queue SET branch_id = NULL WHERE pr = 5'); // the turn check finds the branch by the PR's head too
  ok(s.run(['session', 'start', 'beta']));
  s.git(['branch', 'feat-b']);
  s.gh({ 'view 6': { number: 6, state: 'OPEN', headRefName: 'feat-b', files: [] } });
  ok(s.run(['queue', 'enter', '--pr', '6', '--as', 'beta']));
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [] }, 'view 6': { number: 6, state: 'OPEN', headRefName: 'feat-b', files: [] } });
  ok(s.run(['queue', 'turn', '--pr', '6', '--as', 'beta']));
  assert.deepEqual(holders(s, 'client-page'), []);
  assert.equal(s.sql("SELECT state FROM numbers WHERE kind = 'migration' AND n = 2")[0].state, 'landed');
});

test('N8: number import never moves a landed number', (t) => {
  const s = setup(t);
  ok(s.run(['session', 'start', 'hub', '--hub']));
  const a1 = s.worktree('feat-a1');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a1 }));
  assert.equal(s.run(['take', 'migration'], { cwd: a1 }).out.trim(), '0002');
  s.prs({ 5: 'feat-a1' });
  ok(s.run(['queue', 'enter', '--pr', '5'], { cwd: a1 }));
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a1', files: [] } });
  ok(s.run(['queue', 'done', '--pr', '5'], { cwd: a1 }));
  const a2 = s.worktree('feat-a2');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a2 }));
  const r = s.run(['number', 'import', 'migration', '2', '--for', 'alpha', '--as', 'hub']);
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /0002 .*landed on feat-a1/);
  assert.deepEqual(s.sql("SELECT state, branch FROM numbers WHERE kind = 'migration' AND n = 2").map((x) => `${x.state} ${x.branch}`), ['landed feat-a1']);
});

test('C3: a lead on its own branch registers another session without giving it the branch', (t) => {
  const s = setup(t);
  const l = s.worktree('t3/lead-xyz');
  const lead = { cwd: l, extraEnv: { T3CODE_THREAD_ID: 'LEADTHREAD' } };
  ok(s.run(['session', 'start', 'hub', '--hub'], lead));
  ok(s.run(['session', 'start', 'remote1', '--thread', 'REMOTETHREAD', '--lead', 'LEADTHREAD'], lead));
  let r = s.run(['take', 'migration', '--for', 'remote1'], lead);
  assert.equal(r.code, 0, r.all);
  assert.equal(r.out.trim(), '0002');
  // Outside T3: the hub names itself with --as.
  const l2 = s.worktree('lead2');
  ok(s.run(['session', 'start', 'hub2', '--hub'], { cwd: l2 }));
  ok(s.run(['session', 'start', 'remote2', '--as', 'hub2'], { cwd: l2 }));
  r = s.run(['take', 'migration', '--for', 'remote2', '--as', 'hub2'], { cwd: l2 });
  assert.equal(r.code, 0, r.all);
  const owner = (br) => s.sql('SELECT s.name FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = ?', br)[0].name;
  assert.equal(owner('t3/lead-xyz'), 'hub');
  assert.equal(owner('lead2'), 'hub2');
  assert.deepEqual(s.sql("SELECT name, thread FROM sessions WHERE name LIKE 'remote%' ORDER BY name").map((x) => `${x.name} ${x.thread}`), ['remote1 REMOTETHREAD', 'remote2 null']);
});

test('C4: check-result counts only a run of the repo\'s check command', (t) => {
  const s = setup(t);
  ok(s.run(['run-check', '--', 'echo one-test-file-only']));
  let r = s.run(['check-result']);
  assert.equal(r.code, 4, r.all);
  ok(s.run(['run-check']));
  r = s.run(['check-result']);
  assert.equal(r.code, 0, r.all);
});

test('C7: a Check slots line in ~/.claude/CLAUDE.md beats the one in the S Stack rules', async (t) => {
  const s = setup(t, { slots: 1 });
  mkdirSync(join(s.base, '.claude'));
  writeFileSync(join(s.base, '.claude', 'CLAUDE.md'), '# me\n\n- Check slots: 2.\n');
  const cmd = 'sleep 1.5';
  const one = s.start(['run-check', '--', cmd]);
  const two = s.start(['run-check', '--', cmd]);
  const both = await waitFor(() => s.sql('SELECT COUNT(*) AS c FROM slots')[0].c === 2, 5000);
  await Promise.all([one.done, two.done]);
  assert.ok(both, 'two checks never ran at once');
});
