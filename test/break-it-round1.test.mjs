// Break-it round 1: one test per finding, named after it. Each failed before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, waitFor, DATA } from './helpers.mjs';

const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// Stops a process group this test started (through run-check), if it still runs.
const stopGroup = (pgid) => { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } };
const slotRow = (s) => s.sql('SELECT * FROM slots')[0];
const lines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean) : []);
const holders = (s, area) => s.sql('SELECT s.name FROM claims c JOIN sessions s ON s.id = c.session_id WHERE c.area = ? AND c.released_at IS NULL ORDER BY c.id', area).map((r) => r.name);
const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
const ZEROS = '0000000000000000000000000000000000000000';

// Starts run-check A with `cmd`, waits until it holds the slot with a group and `cmd` has written
// its first line, then returns A, the group id and the order log.
async function holder(t, s, cmd, extraEnv = {}) {
  const log = join(s.base, 'order.log');
  const a = s.start(['run-check', '--', cmd(log)], { extraEnv });
  assert.ok(await waitFor(() => slotRow(s)?.pgid && lines(log).length), `run-check never started its check: ${a.output()}`);
  const pgid = slotRow(s).pgid;
  t.after(() => stopGroup(pgid));
  return { a, pgid, log };
}

const B = (log) => `echo b-start >> ${log}; echo b-end >> ${log}`;

test('F1: SIGTERM, SIGINT and SIGHUP to run-check keep the slot until a check that ignores TERM has finished', async (t) => {
  await Promise.all([['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]].map(async ([sig, code]) => {
    const s = setup(t);
    const { a, pgid, log } = await holder(t, s, (l) => `trap '' TERM; echo a-start >> ${l}; sleep 2; echo a-end >> ${l}`);
    process.kill(a.pid, sig);
    await new Promise((r) => setTimeout(r, 200));
    const b = s.start(['run-check', '--', B(log)]);
    const [ra, rb] = await Promise.all([a.done, b.done]);
    assert.equal(ra.code, code, `${sig}: ${ra.all}`);
    assert.equal(rb.code, 0, rb.all);
    assert.ok(!groupAlive(pgid), `${sig}: A's group still runs`);
    assert.deepEqual(lines(log), ['a-start', 'a-end', 'b-start', 'b-end'], `${sig}: B started while A's group ran`);
  }));
});

test('F1: a check whose TERM trap takes 1.5 s to exit finishes before the next check starts', async (t) => {
  const s = setup(t);
  const { a, pgid, log } = await holder(t, s, (l) => `trap 'sleep 1.5; echo a-trapped >> ${l}; exit 1' TERM; echo a-start >> ${l}; while :; do sleep 0.1; done`);
  process.kill(a.pid, 'SIGTERM');
  await new Promise((r) => setTimeout(r, 200));
  const b = s.start(['run-check', '--', B(log)]);
  await Promise.all([a.done, b.done]);
  assert.ok(!groupAlive(pgid));
  assert.deepEqual(lines(log), ['a-start', 'a-trapped', 'b-start', 'b-end']);
});

test('F1: a check that leaves a background job in its group holds the slot until the group is empty', async (t) => {
  const s = setup(t);
  const { a, pgid, log } = await holder(t, s, (l) => `echo main-start >> ${l}; (sleep 2; echo bg-end >> ${l}) >/dev/null 2>&1 & sleep 0.3; echo main-done`,
    { SSTACK_KILL_GRACE_MS: '500' });
  const ra = await a.done;
  assert.equal(ra.code, 0, ra.all);
  assert.ok(!groupAlive(pgid), 'run-check returned while its group still ran');
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM slots')[0].c, 0);
  const rb = s.run(['run-check', '--', B(log)]);
  assert.equal(rb.code, 0, rb.all);
  await new Promise((r) => setTimeout(r, 2200));
  assert.deepEqual(lines(log).slice(-2), ['b-start', 'b-end'], `A's background job ran on after B started: ${lines(log)}`);
});

test('F1: at the deadline a check that ignores TERM is killed after the grace and the slot is freed', async (t) => {
  const s = setup(t, { data: { ...DATA, check: { command: 'true', timeoutMinutes: 0.02 } } }); // 1.2 s
  const t0 = Date.now();
  const { a, pgid } = await holder(t, s, (l) => `trap '' TERM; echo a-start >> ${l}; sleep 12`, { SSTACK_KILL_GRACE_MS: '500' });
  const ra = await a.done;
  assert.ok(Date.now() - t0 < 8000, `run-check held the slot ${Date.now() - t0} ms past a 1.2 s deadline`);
  assert.notEqual(ra.code, 0);
  assert.match(ra.err, /deadline/);
  assert.ok(!groupAlive(pgid));
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM slots')[0].c, 0);
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM checks')[0].c, 1);
});

test('F1: an uncaught error in run-check still waits for its group to empty before it frees the slot', async (t) => {
  const s = setup(t);
  const { a, pgid, log } = await holder(t, s, (l) => `trap '' TERM; echo a-start >> ${l}; sleep 2; echo a-end >> ${l}`,
    { SSTACK_TEST_THROW: 'run-check' });
  const b = s.start(['run-check', '--', B(log)]);
  const [ra] = await Promise.all([a.done, b.done]);
  assert.notEqual(ra.code, 0);
  assert.ok(!groupAlive(pgid));
  assert.deepEqual(lines(log), ['a-start', 'a-end', 'b-start', 'b-end'], ra.all);
});

test('F2: a granted holder blocks a new plain claim after the plain holder releases', (t) => {
  const s = setup(t);
  for (const n of ['a', 'b', 'c']) assert.equal(s.run(['session', 'start', n]).code, 0);
  assert.equal(s.run(['session', 'start', 'hub', '--hub']).code, 0);
  assert.equal(s.run(['claim', 'client-page', '--as', 'a']).code, 0);
  assert.equal(s.run(['grant', 'client-page', '--to', 'b', '--note', 'a first', '--as', 'hub']).code, 0);
  assert.equal(s.run(['release', 'client-page', '--as', 'a']).code, 0);
  const r = s.run(['claim', 'client-page', '--as', 'c']);
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /client-page is held by b\b/);
  assert.deepEqual(holders(s, 'client-page'), ['b']);
});

test('F3: take never hands out a number that landed on main after init', (t) => {
  const s = setup(t);
  s.write('db/0002_by_hand.sql', 'select 2;\n');
  s.commit('0002 merged by hand');
  assert.equal(s.run(['session', 'start', 'a']).code, 0);
  assert.equal(s.run(['take', 'migration', '--as', 'a']).out.trim(), '0003');
});

test('F3: an import before the first take of a new kind does not hide the git floor', (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3, 4, 5]) s.write(`specs/${String(n).padStart(3, '0')}_x.md`, 'x\n');
  s.write('.sstack/shared.json', JSON.stringify({ ...DATA, numbers: { ...DATA.numbers, spec: { dir: 'specs', file: '^(\\d{3})_[\\w-]+\\.md$', print: '%03d' } } }));
  s.commit('a spec kind added after init');
  assert.equal(s.run(['session', 'start', 'hub', '--hub']).code, 0);
  assert.equal(s.run(['session', 'start', 'a']).code, 0);
  // 002 is on main, so it landed: the import is refused (round 3), and the floor still holds.
  assert.equal(s.run(['number', 'import', 'spec', '2', '--for', 'a', '--as', 'hub']).code, 3);
  assert.equal(s.run(['take', 'spec', '--as', 'a']).out.trim(), '006');
  assert.match(s.run(['status']).out, /next spec: 007/);
});

function branchOf(t, name = 'feat-b', session = 'beta') {
  const s = setup(t);
  const wt = s.worktree(name);
  assert.equal(s.run(['session', 'start', session], { cwd: wt }).code, 0);
  return { s, wt };
}

test('F4: a number on main under another name fails N2 (file kind and line kind)', (t) => {
  const { s, wt } = branchOf(t);
  s.write('db/0001_beta.sql', 'select 9;\n', wt);
  s.commit('reuses 0001', wt);
  let r = s.run(['check'], { cwd: wt });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /N2 0001 .*0001_init\.sql.*0001_beta\.sql|N2 0001 .*0001_beta\.sql.*0001_init\.sql/);
  s.git(['reset', '-q', '--hard', 'HEAD~1'], wt);
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n### D-1 · x\n', wt);
  s.commit('reuses D-1', wt);
  r = s.run(['check'], { cwd: wt });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /N2 D-1 .*### D-1 · x/);
});

test('F4: two files with one number in one branch fail N2', (t) => {
  const { s, wt } = branchOf(t);
  assert.equal(s.run(['take', 'migration'], { cwd: wt }).out.trim(), '0002');
  s.write('db/0002_first.sql', 'select 1;\n', wt);
  s.write('db/0002_second.sql', 'select 2;\n', wt);
  s.commit('two files, one number', wt);
  const r = s.run(['check'], { cwd: wt });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /N2 0002 .*0002_first\.sql.*0002_second\.sql/);
});

// alpha on feat-a holds client-page; beta on feat-b edits it.
function clash(t, data) {
  const s = setup(t, data ? { data } : {});
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  assert.equal(s.run(['session', 'start', 'alpha'], { cwd: a }).code, 0);
  assert.equal(s.run(['session', 'start', 'beta'], { cwd: b }).code, 0);
  assert.equal(s.run(['claim', 'client-page'], { cwd: a }).code, 0);
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  return { s, a, b };
}

test('F5: every refspec form that pushes a branch is checked; deletes and tags are skipped', (t) => {
  const { s, b } = clash(t);
  const sha = s.commit('beta edits the client page', b);
  for (const local of ['HEAD', 'refs/heads/feat-b', 'refs/heads/other-name']) {
    const r = s.run(['check', '--push'], { cwd: b, input: `${local} ${sha} refs/heads/feat-b ${ZEROS}\n` });
    assert.equal(r.code, 3, `${local}: ${r.all}`);
    assert.match(r.err, /client-page is held by alpha/);
  }
  let r = s.run(['check', '--push'], { cwd: b, input: `(delete) ${ZEROS} refs/heads/feat-b ${sha}\n` });
  assert.equal(r.code, 0, r.all);
  r = s.run(['check', '--push'], { cwd: b, input: `refs/tags/v1 ${sha} refs/tags/v1 ${ZEROS}\n` });
  assert.equal(r.code, 0, r.all);
});

test('F6: a failing push check claims nothing (a clash on one area, or an N1/N2 problem)', (t) => {
  const data = { ...DATA, areas: { ...DATA.areas, 'job-page': { mode: 'one', paths: ['app/jobs/**'] } } };
  const { s, b } = clash(t, data);
  s.write('app/jobs/page.tsx', 'export default 1;\n', b);
  s.commit('beta edits both pages', b);
  let r = s.run(['check'], { cwd: b });
  assert.equal(r.code, 3, r.all);
  assert.deepEqual(holders(s, 'job-page'), [], 'job-page was claimed by a check that failed');
  // Now client-page is free, but the branch adds a number nobody took.
  assert.equal(s.run(['release', 'client-page', '--as', 'alpha']).code, 0);
  s.write('db/0002_beta.sql', 'select 2;\n', b);
  s.commit('beta adds a number by hand', b);
  r = s.run(['check'], { cwd: b });
  assert.equal(r.code, 4, r.all);
  assert.deepEqual(holders(s, 'job-page'), []);
  assert.deepEqual(holders(s, 'client-page'), []);
});

test('F7: a dead check slot does not stop the 45-minute merge-turn stall', async (t) => {
  const { s, a, b } = clash(t);
  s.prs({ 5: 'feat-a', 6: 'feat-b' });
  assert.equal(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }).code, 0);
  assert.equal(s.run(['queue', 'enter', '--pr', '6'], { cwd: b }).code, 0);
  const dead = spawn('true');
  await new Promise((r) => dead.on('close', r));
  const alpha = s.sql("SELECT id FROM sessions WHERE name = 'alpha'")[0].id;
  s.sql("INSERT INTO slots(slot, session_id, pid, pgid, started_at, deadline_at) VALUES (1, ?, ?, ?, ?, ?)", alpha, dead.pid, dead.pid, minutesAgo(50), new Date(Date.now() + 3600000).toISOString());
  s.sql('UPDATE queue SET turn_at = ?, beat_at = ? WHERE pr = 5', minutesAgo(46), minutesAgo(46));
  s.sql("UPDATE sessions SET last_seen_at = ? WHERE name = 'alpha'", minutesAgo(46));
  const r = s.run(['queue', 'turn', '--pr', '6'], { cwd: b });
  assert.equal(r.code, 0, r.all);
});

test('F8: one session adding one number on two of its own branches fails N1/N2 on the branch that did not take it', (t) => {
  const s = setup(t);
  const a1 = s.worktree('feat-a1');
  const a2 = s.worktree('feat-a2');
  assert.equal(s.run(['session', 'start', 'alpha'], { cwd: a1 }).code, 0);
  assert.equal(s.run(['session', 'start', 'alpha'], { cwd: a2 }).code, 0);
  assert.equal(s.run(['take', 'migration'], { cwd: a1 }).out.trim(), '0002');
  s.write('db/0002_one.sql', 'select 1;\n', a1);
  s.commit('one', a1);
  s.write('db/0002_two.sql', 'select 2;\n', a2);
  s.commit('two', a2);
  let r = s.run(['check'], { cwd: a2 });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /0002 .*feat-a1/);
  r = s.run(['check'], { cwd: a1 });
  assert.equal(r.code, 0, r.all);
});

test('F9: session start takes over a push-registered branch whose claim overlaps its own, with no crash', (t) => {
  const s = setup(t);
  const x = s.worktree('feat-x');
  assert.equal(s.run(['session', 'start', 'alpha']).code, 0);
  assert.equal(s.run(['claim', 'lockfile', '--as', 'alpha']).code, 0);
  s.write('pnpm-lock.yaml', 'lock: x\n', x);
  s.commit('x', x);
  assert.equal(s.run(['check'], { cwd: x }).code, 0);
  assert.deepEqual(holders(s, 'lockfile'), ['alpha', 'feat-x']);
  const r = s.run(['session', 'start', 'alpha'], { cwd: x });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(holders(s, 'lockfile'), ['alpha']);
  assert.equal(s.sql("SELECT s.name FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = 'feat-x'")[0].name, 'alpha');
  assert.equal(s.sql("SELECT b.branch FROM claims c JOIN branches b ON b.id = c.branch_id WHERE c.area = 'lockfile' AND c.released_at IS NULL")[0].branch, 'feat-x');
});

test('F9: a real session named after its branch keeps it; session start of another name exits 3', (t) => {
  const s = setup(t);
  const y = s.worktree('feat-y');
  assert.equal(s.run(['session', 'start', 'feat-y'], { cwd: y }).code, 0);
  assert.equal(s.run(['claim', 'client-page'], { cwd: y }).code, 0);
  const r = s.run(['session', 'start', 'thief'], { cwd: y });
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /Branch feat-y belongs to session feat-y/);
  assert.deepEqual(holders(s, 'client-page'), ['feat-y']);
});

test('F10: queue enter --after with a value that is not a PR number exits 1 and enters nothing', (t) => {
  const s = setup(t);
  assert.equal(s.run(['session', 'start', 'a']).code, 0);
  const r = s.run(['queue', 'enter', '--pr', '5', '--after', '#4', '--as', 'a']);
  assert.equal(r.code, 1, r.all);
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM queue')[0].c, 0);
});

test('F11: numbers taken --for or imported, and claims made before the branch, land and release at queue done', (t) => {
  const s = setup(t);
  assert.equal(s.run(['session', 'start', 'hub', '--hub']).code, 0);
  assert.equal(s.run(['session', 'start', 'alpha']).code, 0);
  const hub = { extraEnv: { SSTACK_SESSION: 'hub' } };
  // Before alpha has a branch: a claim, and a number the hub takes for it.
  assert.equal(s.run(['claim', 'client-page', '--as', 'alpha']).code, 0);
  assert.equal(s.run(['take', 'migration', '--for', 'alpha'], hub).out.trim(), '0002');
  const a = s.worktree('feat-a');
  assert.equal(s.run(['session', 'start', 'alpha'], { cwd: a }).code, 0);
  // After: one more taken for it from main, and one imported.
  assert.equal(s.run(['take', 'migration', '--for', 'alpha'], hub).out.trim(), '0003');
  assert.equal(s.run(['number', 'import', 'migration', '9', '--for', 'alpha'], hub).code, 0);
  assert.deepEqual(s.sql("SELECT n, branch FROM numbers WHERE source != 'seen' ORDER BY n").map((r) => `${r.n} ${r.branch}`), ['2 feat-a', '3 feat-a', '9 feat-a']);
  s.prs({ 5: 'feat-a' });
  assert.equal(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }).code, 0);
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [] } });
  const r = s.run(['queue', 'done', '--pr', '5'], { cwd: a });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(holders(s, 'client-page'), []);
  assert.deepEqual(s.sql("SELECT DISTINCT state FROM numbers WHERE source != 'seen'").map((r) => r.state), ['landed']);
});

test('F12: sstack --help prints usage and exits 0', (t) => {
  const s = setup(t, { init: false });
  for (const flag of ['--help', '-h', 'help']) {
    const r = s.run([flag]);
    assert.equal(r.code, 0, `${flag}: ${r.all}`);
    assert.match(r.out, /sstack init/);
  }
});
