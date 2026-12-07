// A role's branch belongs to its session. A builder is a role, not a session: it never runs
// `session start`. Its branch is built on its lead's branch, so the work there is the lead's.
// The one rule (context.mjs ownerFor): a branch no session registered itself, pushed by a caller no
// session names, belongs to the session whose open branch it is built on (the nearest one).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setup } from './helpers.mjs';

const ZEROS = '0000000000000000000000000000000000000000';
const ok = (r) => assert.equal(r.code, 0, r.all);
const holders = (s, area) => s.sql('SELECT s.name FROM claims c JOIN sessions s ON s.id = c.session_id WHERE c.area = ? AND c.released_at IS NULL ORDER BY c.id', area).map((r) => r.name);
const ownerOf = (s, branch) => s.sql('SELECT s.name FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = ?', branch)[0]?.name;
const sessions = (s) => s.sql('SELECT name FROM sessions ORDER BY id').map((r) => r.name);

// A worktree for a new branch made from another ref.
function stacked(s, branch, from) {
  const path = join(s.base, `wt-${branch}`);
  s.git(['worktree', 'add', '-q', '-b', branch, path, from]);
  return path;
}
const push = (s, cwd, branch, extraEnv = {}) => {
  const sha = s.git(['rev-parse', 'HEAD'], cwd);
  return s.run(['check', '--push'], { cwd, extraEnv, input: `refs/heads/${branch} ${sha} refs/heads/${branch} ${ZEROS}\n` });
};
const LEAD = { T3CODE_THREAD_ID: 'LEAD-THREAD' };
const CHILD = { T3CODE_THREAD_ID: 'CHILD-THREAD' }; // a delegated builder: a thread no session names

// The lead registers, works on feat-lead and pushes, so it holds client-page.
function lead(s) {
  const l = s.worktree('feat-lead');
  ok(s.run(['session', 'start', 'lead', '--lead', 'HUB'], { cwd: l, extraEnv: LEAD }));
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', l);
  s.commit('lead', l);
  ok(push(s, l, 'feat-lead', LEAD));
  assert.deepEqual(holders(s, 'client-page'), ['lead']);
  return l;
}

test('the push check: a builder pushing its branch built on its lead\'s branch passes as the lead', (t) => {
  const s = setup(t);
  lead(s);
  const b = stacked(s, 'feat-build', 'feat-lead');
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('builder', b);
  const r = push(s, b, 'feat-build', CHILD);
  ok(r);
  assert.equal(ownerOf(s, 'feat-build'), 'lead');
  assert.deepEqual(holders(s, 'client-page'), ['lead']);
  assert.deepEqual(sessions(s), ['lead']);
});

test('the same push from a plain terminal (no thread at all) passes as the lead', (t) => {
  const s = setup(t);
  lead(s);
  const b = stacked(s, 'feat-build', 'feat-lead');
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('builder', b);
  ok(push(s, b, 'feat-build'));
  assert.equal(ownerOf(s, 'feat-build'), 'lead');
});

test('take and claim from the builder\'s worktree act for the lead, on the builder\'s branch', (t) => {
  const s = setup(t);
  lead(s);
  const b = stacked(s, 'feat-build', 'feat-lead');
  s.write('README.md', 'builder\n', b);
  s.commit('builder', b);
  const r = s.run(['take', 'migration'], { cwd: b, extraEnv: CHILD });
  ok(r);
  assert.equal(r.out.trim(), '0002');
  assert.deepEqual(s.sql("SELECT s.name, n.branch FROM numbers n JOIN sessions s ON s.id = n.session_id WHERE n.kind = 'migration' AND n.n = 2").map((x) => [x.name, x.branch]), [['lead', 'feat-build']]);
  ok(s.run(['claim', 'lockfile'], { cwd: b, extraEnv: CHILD }));
  assert.deepEqual(holders(s, 'lockfile'), ['lead']);
  s.write('db/0002_build.sql', 'select 2;\n', b);
  s.commit('builder migration', b);
  ok(push(s, b, 'feat-build', CHILD));
  assert.deepEqual(sessions(s), ['lead']);
});

test('a branch the push check already gave a made-up session moves to the lead at its next push', (t) => {
  const s = setup(t);
  // The builder pushed first, before the lead had a branch: the push check made up a session.
  const l = s.worktree('feat-lead');
  ok(s.run(['session', 'start', 'lead'], { cwd: l, extraEnv: LEAD }));
  s.write('README.md', 'lead\n', l);
  s.commit('lead', l);
  const b = stacked(s, 'feat-build', 'feat-lead');
  s.write('pnpm-lock.yaml', 'lock: 3\n', b);
  s.commit('builder', b);
  const made = s.git(['rev-parse', 'HEAD'], b);
  // Simulate the state the pilot found: the branch registered to its own made-up session.
  s.sql("INSERT INTO sessions(repo_id, name, thread, role, state, note, auto, started_at, last_seen_at) VALUES (1, 'feat-build', 'CHILD-THREAD', 'session', 'active', 'registered by the push check', 1, '2026-01-01', '2026-01-01')");
  s.sql("INSERT INTO branches(repo_id, session_id, branch, worktree, state, added_at) VALUES (1, (SELECT id FROM sessions WHERE name = 'feat-build'), 'feat-build', ?, 'open', '2026-01-01')", b);
  // The lead then claims client-page on its own branch.
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', l);
  s.commit('lead takes the page', l);
  ok(push(s, l, 'feat-lead', LEAD));
  s.git(['rebase', '-q', 'feat-lead'], b);
  assert.notEqual(s.git(['rev-parse', 'HEAD'], b), made);
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('builder edits the page', b);
  const r = push(s, b, 'feat-build', CHILD);
  ok(r);
  assert.equal(ownerOf(s, 'feat-build'), 'lead');
  assert.equal(s.sql("SELECT state FROM sessions WHERE name = 'feat-build'")[0].state, 'done');
  assert.deepEqual(holders(s, 'client-page'), ['lead']);
});

test('still a clash: a registered session on a branch built on the lead\'s branch', (t) => {
  const s = setup(t);
  lead(s);
  const b = stacked(s, 'feat-rival', 'feat-lead');
  const RIVAL = { T3CODE_THREAD_ID: 'RIVAL-THREAD' };
  ok(s.run(['session', 'start', 'rival'], { cwd: b, extraEnv: RIVAL }));
  s.write('app/clients/[id]/page.tsx', 'export default 9;\n', b);
  s.commit('rival', b);
  const r = push(s, b, 'feat-rival', RIVAL);
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /client-page is held by lead/);
  assert.equal(ownerOf(s, 'feat-rival'), 'rival');
});

test('still a clash: an unregistered branch made from main, not from the lead\'s branch', (t) => {
  const s = setup(t);
  lead(s);
  const b = s.worktree('feat-other');
  s.write('app/clients/[id]/page.tsx', 'export default 9;\n', b);
  s.commit('other', b);
  const r = push(s, b, 'feat-other', CHILD);
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /client-page is held by lead/);
  assert.notEqual(ownerOf(s, 'feat-other'), 'lead');
});

test('a lead branch with no commits of its own adopts nothing', (t) => {
  const s = setup(t);
  const l = s.worktree('feat-lead');
  ok(s.run(['session', 'start', 'lead'], { cwd: l, extraEnv: LEAD })); // feat-lead is main's tip
  const b = s.worktree('feat-other');
  s.write('README.md', 'other\n', b);
  s.commit('other', b);
  ok(push(s, b, 'feat-other', CHILD));
  assert.equal(ownerOf(s, 'feat-other'), 'feat-other');
});

test('the nearest session wins: a branch built on beta\'s branch, which is built on the lead\'s, is beta\'s', (t) => {
  const s = setup(t);
  const l = s.worktree('feat-lead');
  ok(s.run(['session', 'start', 'lead'], { cwd: l, extraEnv: LEAD }));
  s.write('README.md', 'lead\n', l);
  s.commit('lead', l);
  const m = stacked(s, 'feat-beta', 'feat-lead');
  const BETA = { T3CODE_THREAD_ID: 'BETA-THREAD' };
  ok(s.run(['session', 'start', 'beta'], { cwd: m, extraEnv: BETA }));
  s.write('README.md', 'beta\n', m);
  s.commit('beta', m);
  const b = stacked(s, 'feat-build', 'feat-beta');
  s.write('pnpm-lock.yaml', 'lock: 2\n', b);
  s.commit('builder', b);
  ok(push(s, b, 'feat-build', CHILD));
  assert.equal(ownerOf(s, 'feat-build'), 'beta');
});

test('built on two sessions\' branches that neither contains the other: no session adopts it, and the clash names the holder', (t) => {
  const s = setup(t);
  lead(s);
  const m = s.worktree('feat-beta');
  const BETA = { T3CODE_THREAD_ID: 'BETA-THREAD' };
  ok(s.run(['session', 'start', 'beta'], { cwd: m, extraEnv: BETA }));
  s.write('README.md', 'beta\n', m);
  s.commit('beta', m);
  const b = stacked(s, 'feat-both', 'feat-lead');
  s.git(['merge', '-q', '--no-edit', 'feat-beta'], b);
  s.write('app/clients/[id]/page.tsx', 'export default 9;\n', b);
  s.commit('both', b);
  const r = push(s, b, 'feat-both', CHILD);
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /client-page is held by lead/);
  assert.equal(ownerOf(s, 'feat-both'), 'feat-both');
});

test('a role acts for its lead\'s work, not as the lead: no session pause or done, and no hub power', (t) => {
  const s = setup(t);
  const HUB = { T3CODE_THREAD_ID: 'HUB-THREAD' };
  const h = s.worktree('feat-hub');
  ok(s.run(['session', 'start', 'hub', '--hub'], { cwd: h, extraEnv: HUB }));
  s.write('README.md', 'hub\n', h);
  s.commit('hub work', h);
  const b = stacked(s, 'feat-build', 'feat-hub');
  for (const args of [['session', 'pause'], ['session', 'done'], ['number', 'import', 'migration', '7', '--for', 'hub'], ['grant', 'client-page', '--to', 'hub', '--note', 'x']]) {
    const r = s.run(args, { cwd: b, extraEnv: CHILD });
    assert.equal(r.code, 4, `${args.join(' ')}: ${r.all}`);
    assert.match(r.err, /for session hub itself/);
  }
  assert.equal(s.sql("SELECT state FROM sessions WHERE name = 'hub'")[0].state, 'active');
  // Its own work still goes through as the hub's.
  ok(s.run(['take', 'decision'], { cwd: b, extraEnv: CHILD }));
  ok(s.run(['session', 'pause'], { cwd: h, extraEnv: HUB })); // the session itself still can
});

// Break-it round 1 (Opus seat): P1 to P3. Each failed at 71cfc68.
test('P1: the lead keeps committing after the builder branched, and the builder rebases: still the lead\'s', (t) => {
  const s = setup(t);
  const l = lead(s);
  const b = stacked(s, 'feat-build', 'feat-lead');
  s.write('README.md', 'lead more\n', l);
  s.commit('lead keeps working', l);
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('builder', b);
  ok(push(s, b, 'feat-build', CHILD));
  assert.equal(ownerOf(s, 'feat-build'), 'lead');
  s.git(['rebase', '-q', 'feat-lead'], b);
  ok(push(s, b, 'feat-build', CHILD));
  assert.deepEqual(sessions(s), ['lead']);
});

test('P2: the lead claims before its first commit; the branch made from it (and renamed) is the lead\'s', (t) => {
  const s = setup(t);
  const l = s.worktree('feat-lead');
  ok(s.run(['session', 'start', 'lead'], { cwd: l, extraEnv: LEAD }));
  ok(s.run(['claim', 'client-page'], { cwd: l, extraEnv: LEAD }));
  const b = stacked(s, 'tmp-123', 'feat-lead');
  s.git(['branch', '-m', 'feat-build'], b); // T3 makes a child's branch, then renames it
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('builder', b);
  const r = push(s, b, 'feat-build', CHILD);
  ok(r);
  assert.match(r.err + r.out, /R1 feat-build is built on feat-lead, so it is lead's/);
  assert.equal(ownerOf(s, 'feat-build'), 'lead');
  assert.deepEqual(holders(s, 'client-page'), ['lead']);
});

test('P3: a role cannot release its lead\'s claims, void its numbers or use the merge queue', (t) => {
  const s = setup(t);
  const l = lead(s);
  const n = s.run(['take', 'migration'], { cwd: l, extraEnv: LEAD }).out.trim();
  const b = stacked(s, 'feat-build', 'feat-lead');
  for (const args of [['release', '--all'], ['release', 'client-page'], ['number', 'void', 'migration', n], ['queue', 'enter', '--pr', '7']]) {
    const r = s.run(args, { cwd: b, extraEnv: CHILD });
    assert.equal(r.code, 4, `${args.join(' ')}: ${r.all}`);
    assert.match(r.err, /for session lead itself/);
  }
  assert.deepEqual(holders(s, 'client-page'), ['lead']);
  assert.equal(s.sql("SELECT state FROM numbers WHERE kind = 'migration' AND n = ?", Number(n))[0].state, 'held');
});

test('a session that forgot session start: the push names the adoption, and session start then takes the branch, and its push clashes', (t) => {
  const s = setup(t);
  lead(s);
  const b = stacked(s, 'feat-mine', 'feat-lead');
  s.write('README.md', 'mine\n', b);
  s.commit('mine', b);
  const MINE = { T3CODE_THREAD_ID: 'MINE-THREAD' };
  const r = push(s, b, 'feat-mine', MINE);
  ok(r);
  assert.match(r.err + r.out, /R1 feat-mine is built on feat-lead, so it is lead's/);
  ok(s.run(['session', 'start', 'mine'], { cwd: b, extraEnv: MINE }));
  assert.equal(ownerOf(s, 'feat-mine'), 'mine');
  assert.equal(s.sql("SELECT role_of FROM branches WHERE branch = 'feat-mine'")[0].role_of, null);
  s.write('app/clients/[id]/page.tsx', 'export default 8;\n', b);
  s.commit('mine edits the page', b);
  const r2 = push(s, b, 'feat-mine', MINE);
  assert.equal(r2.code, 3, r2.all);
  assert.match(r2.err, /client-page is held by lead/);
});

test('a state file made before branches.role_of gets the column, and adoption works on it', (t) => {
  const s = setup(t);
  s.sql('ALTER TABLE branches DROP COLUMN role_of'); // the old schema
  lead(s);
  const b = stacked(s, 'feat-build', 'feat-lead');
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('builder', b);
  ok(push(s, b, 'feat-build', CHILD));
  assert.equal(ownerOf(s, 'feat-build'), 'lead');
  assert.ok(s.sql("SELECT role_of FROM branches WHERE branch = 'feat-build'")[0].role_of);
});
