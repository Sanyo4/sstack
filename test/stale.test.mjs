// Design section 7: one test per stale case that can be tested on this machine.
// The two check-slot cases live in run-check.test.mjs, the crash mid-write case in races.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './helpers.mjs';

const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();

// alpha on feat-a holds client-page (and changes it); beta on feat-b wants it.
function twoSessions(t, opts) {
  const s = setup(t, opts);
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  assert.equal(s.run(['session', 'start', 'alpha', '--thread', 'thr-a', '--lead', 'thr-hub'], { cwd: a }).code, 0);
  assert.equal(s.run(['session', 'start', 'beta', '--thread', 'thr-b', '--lead', 'thr-hub'], { cwd: b }).code, 0);
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', a);
  s.commit('alpha edits the client page', a);
  const c = s.run(['claim', 'client-page', '--note', 'one panel'], { cwd: a });
  assert.equal(c.code, 0, c.all);
  s.prs({ 5: 'feat-a', 6: 'feat-b' });
  return { s, a, b };
}

const holderOf = (s, area) => s.sql('SELECT s.name FROM claims c JOIN sessions s ON s.id = c.session_id WHERE c.area = ? AND c.released_at IS NULL', area).map((r) => r.name);

test('stale: branch merged, queue done releases its claims at once and lands its numbers', (t) => {
  const { s, a, b } = twoSessions(t);
  assert.equal(s.run(['take', 'migration'], { cwd: a }).out.trim(), '0002');
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('beta touches it too', b);
  assert.equal(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }).code, 0);
  s.gh({ 'view 5': { number: 5, state: 'MERGED', headRefName: 'feat-a', files: [{ path: 'app/clients/[id]/page.tsx' }] } });
  const r = s.run(['queue', 'done', '--pr', '5'], { cwd: a });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /PR #5 merged\. Branch feat-a closed out/);
  assert.match(r.out, /beta {2}thread thr-b {2}branch feat-b {2}app\/clients\/\[id\]\/page\.tsx/);
  assert.deepEqual(holderOf(s, 'client-page'), []);
  assert.equal(s.sql("SELECT state FROM numbers WHERE n = 2 AND kind = 'migration'")[0].state, 'landed');
  assert.equal(s.sql('SELECT state FROM queue WHERE pr = 5')[0].state, 'merged');
  assert.equal(s.run(['claim', 'client-page'], { cwd: b }).code, 0);
});

test('stale: queue done refuses a PR that GitHub says is not merged', (t) => {
  const { s, a } = twoSessions(t);
  assert.equal(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }).code, 0);
  s.gh({ 'view 5': { number: 5, state: 'OPEN', headRefName: 'feat-a', files: [] } });
  const r = s.run(['queue', 'done', '--pr', '5'], { cwd: a });
  assert.equal(r.code, 4);
  assert.deepEqual(holderOf(s, 'client-page'), ['alpha']);
});

test('stale: branch merged outside the queue, the next clash asks GitHub and releases', (t) => {
  const { s, b } = twoSessions(t);
  s.gh({ 'list feat-a': [{ number: 5, state: 'MERGED' }] });
  const r = s.run(['claim', 'client-page'], { cwd: b });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(holderOf(s, 'client-page'), ['beta']);
  assert.equal(s.sql("SELECT release_reason FROM claims WHERE session_id = (SELECT id FROM sessions WHERE name = 'alpha')")[0].release_reason, 'branch merged');
});

test('stale: GitHub is asked at most once per branch per 60 s', (t) => {
  const { s, b } = twoSessions(t);
  s.gh({ 'list feat-a': [{ number: 5, state: 'OPEN' }] });
  for (let i = 0; i < 3; i++) assert.equal(s.run(['claim', 'client-page'], { cwd: b }).code, 3);
  assert.equal(s.run(['status'], { cwd: b }).code, 0);
  assert.equal(s.ghCalls().filter((c) => c.includes('--head feat-a')).length, 1);
  // 61 s later it asks again.
  s.sql("UPDATE branches SET checked_at = ? WHERE branch = 'feat-a'", minutesAgo(1.02));
  assert.equal(s.run(['claim', 'client-page'], { cwd: b }).code, 3);
  assert.equal(s.ghCalls().filter((c) => c.includes('--head feat-a')).length, 2);
});

test('stale: branch abandoned, PR closed, released at the next clash', (t) => {
  const { s, b } = twoSessions(t);
  s.gh({ 'list feat-a': [{ number: 5, state: 'CLOSED' }] });
  assert.equal(s.run(['claim', 'client-page'], { cwd: b }).code, 0);
  assert.deepEqual(holderOf(s, 'client-page'), ['beta']);
});

test('stale: branch abandoned, gone locally and on origin, released at the next status', (t) => {
  const s = setup(t, { init: false });
  const bare = join(s.base, 'origin.git');
  s.git(['init', '-q', '--bare', bare], s.base);
  s.git(['remote', 'add', 'origin', bare]);
  s.git(['push', '-q', 'origin', 'main']);
  s.git(['remote', 'set-head', 'origin', 'main']);
  assert.equal(s.run(['init']).code, 0);
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  assert.equal(s.run(['session', 'start', 'alpha'], { cwd: a }).code, 0);
  assert.equal(s.run(['session', 'start', 'beta'], { cwd: b }).code, 0);
  assert.equal(s.run(['claim', 'client-page'], { cwd: a }).code, 0);
  s.git(['push', '-q', 'origin', 'feat-a'], a);
  s.git(['worktree', 'remove', a]);
  s.git(['branch', '-q', '-D', 'feat-a']);
  // Gone locally but still on origin: it stands.
  assert.equal(s.run(['claim', 'client-page'], { cwd: b }).code, 3);
  s.git(['push', '-q', 'origin', '--delete', 'feat-a']);
  s.sql("UPDATE branches SET checked_at = ? WHERE branch = 'feat-a'", minutesAgo(2));
  const st = s.run(['status'], { cwd: b });
  assert.equal(st.code, 0, st.all);
  assert.match(st.out, /feat-a: branch is gone locally and on origin/);
  assert.deepEqual(holderOf(s, 'client-page'), []);
});

test('stale: session finished, session done releases claims, leaves the queue, voids numbers', (t) => {
  const { s, a, b } = twoSessions(t);
  assert.equal(s.run(['take', 'migration'], { cwd: a }).code, 0);
  assert.equal(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }).code, 0);
  assert.equal(s.run(['queue', 'enter', '--pr', '6'], { cwd: b }).code, 0);
  const r = s.run(['session', 'done'], { cwd: a });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /Released 1 claims, left 1 queue places, voided 1 unused numbers/);
  assert.deepEqual(holderOf(s, 'client-page'), []);
  assert.equal(s.run(['queue', 'turn', '--pr', '6'], { cwd: b }).code, 0, 'the turn moved on');
});

test('stale: session died, branch still there, no PR: nothing by itself; the hub releases with a reason, logged', (t) => {
  const { s, b } = twoSessions(t);
  s.sql("UPDATE sessions SET last_seen_at = ? WHERE name = 'alpha'", minutesAgo(180));
  let r = s.run(['claim', 'client-page'], { cwd: b });
  assert.equal(r.code, 3);
  assert.match(r.err, /client-page is held by alpha\n {2}branch {2}feat-a {3}PR none {3}since .* {3}last seen 3 h ago\n {2}thread {2}thr-a\n {2}note {4}one panel\nAsk your lead \(thr-hub\) who goes first\. Nothing was claimed\./);
  assert.equal(s.run(['session', 'start', 'hub', '--hub']).code, 0);
  r = s.run(['release', 'client-page', '--session', 'alpha', '--reason', 'session died'], { extraEnv: { SSTACK_SESSION: 'hub' } });
  assert.equal(r.code, 0, r.all);
  assert.match(s.sql("SELECT detail FROM events WHERE command = 'release'")[0].detail, /session died/);
  assert.equal(s.git(['branch', '--list', 'feat-a']).includes('feat-a'), true, 'the branch is not touched');
  assert.equal(s.run(['claim', 'client-page'], { cwd: b }).code, 0);
});

test('stale: session paused for days, its claims stand', (t) => {
  const { s, a, b } = twoSessions(t);
  assert.equal(s.run(['session', 'pause', '--note', 'back monday'], { cwd: a }).code, 0);
  s.sql("UPDATE sessions SET last_seen_at = ? WHERE name = 'alpha'", minutesAgo(5 * 24 * 60));
  const r = s.run(['claim', 'client-page'], { cwd: b });
  assert.equal(r.code, 3);
  assert.match(r.err, /last seen 5 days ago/);
  assert.deepEqual(holderOf(s, 'client-page'), ['alpha']);
});

test('stale: died holding the merge turn, the PR merged: the next waiter sees it on GitHub and hands the turn on', (t) => {
  const { s, a, b } = twoSessions(t, { queue: 'serial' });
  assert.equal(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }).code, 0);
  assert.equal(s.run(['queue', 'enter', '--pr', '6'], { cwd: b }).code, 0);
  s.gh({ 'view 5': { number: 5, state: 'OPEN' } });
  let r = s.run(['queue', 'turn', '--pr', '6'], { cwd: b });
  assert.equal(r.code, 3);
  assert.match(r.err, /PR #5 has the turn \(session alpha, thread thr-a\)/);
  s.gh({ 'view 5': { number: 5, state: 'MERGED' } });
  s.sql("UPDATE queue SET checked_at = NULL WHERE pr = 5");
  r = s.run(['queue', 'turn', '--pr', '6'], { cwd: b });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(holderOf(s, 'client-page'), [], 'the merged branch released its claims');
});

test('stale: died holding the merge turn, 45 minutes with no command: the turn moves on, and the slow session waits again', (t) => {
  const { s, a, b } = twoSessions(t, { queue: 'serial' });
  assert.equal(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }).code, 0);
  assert.equal(s.run(['queue', 'enter', '--pr', '6'], { cwd: b }).code, 0);
  s.gh({ 'view 5': { number: 5, state: 'OPEN' } });
  s.sql("UPDATE queue SET turn_at = ?, beat_at = ? WHERE pr = 5", minutesAgo(44), minutesAgo(44));
  s.sql("UPDATE sessions SET last_seen_at = ? WHERE name = 'alpha'", minutesAgo(44));
  assert.equal(s.run(['queue', 'turn', '--pr', '6'], { cwd: b }).code, 3, 'not yet at 44 minutes');
  s.sql("UPDATE queue SET turn_at = ?, beat_at = ? WHERE pr = 5", minutesAgo(46), minutesAgo(46));
  s.sql("UPDATE sessions SET last_seen_at = ? WHERE name = 'alpha'", minutesAgo(46));
  assert.equal(s.run(['queue', 'turn', '--pr', '6'], { cwd: b }).code, 0);
  const r = s.run(['queue', 'turn', '--pr', '5'], { cwd: a });
  assert.equal(r.code, 3);
  assert.match(r.err, /PR #6 has the turn/);
  assert.equal(s.sql('SELECT state FROM queue WHERE pr = 5')[0].state, 'waiting');
});

test('stale: crash between taking a number and using it: held, then void at session done, never given out again', (t) => {
  const s = setup(t);
  assert.equal(s.run(['session', 'start', 'a']).code, 0);
  assert.equal(s.run(['take', 'migration', '--session', 'a']).out.trim(), '0002');
  assert.equal(s.sql('SELECT state FROM numbers WHERE n = 2')[0].state, 'held');
  assert.equal(s.run(['session', 'done', '--session', 'a']).code, 0);
  assert.equal(s.sql('SELECT state FROM numbers WHERE n = 2')[0].state, 'void');
  assert.equal(s.run(['session', 'start', 'b']).code, 0);
  assert.equal(s.run(['take', 'migration', '--session', 'b']).out.trim(), '0003');
});

test('stale: state file deleted, init rebuilds number floors from git and claims come back at the next push check', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  assert.equal(s.run(['session', 'start', 'alpha'], { cwd: a }).code, 0);
  assert.equal(s.run(['take', 'migration'], { cwd: a }).out.trim(), '0002');
  s.write('db/0002_alpha.sql', 'select 2;\n', a);
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', a);
  s.commit('alpha', a);
  rmSync(s.stateDir, { recursive: true, force: true });
  assert.equal(s.run(['status']).code, 2);
  const r = s.run(['init']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /migration: highest on any ref 0002, next 0003/);
  assert.equal(s.run(['session', 'start', 'beta']).code, 0);
  assert.equal(s.run(['take', 'migration', '--session', 'beta']).out.trim(), '0003');
  // The push check registers the branch again. Its 0002 was seen, not taken, so it fails and claims nothing;
  // the hub imports the number, and the next push check passes and takes the area back.
  let c = s.run(['check'], { cwd: a });
  assert.equal(c.code, 4, c.all);
  assert.match(c.err, /N1 0002 \(0002_alpha\.sql\) was never taken through sstack/);
  assert.deepEqual(holderOf(s, 'client-page'), []);
  assert.equal(s.run(['session', 'start', 'hub', '--hub']).code, 0);
  assert.equal(s.run(['number', 'import', 'migration', '0002', '--for', 'feat-a'], { extraEnv: { SSTACK_SESSION: 'hub' } }).code, 0);
  c = s.run(['check'], { cwd: a });
  assert.equal(c.code, 0, c.all);
  assert.deepEqual(holderOf(s, 'client-page'), ['feat-a']);
});
