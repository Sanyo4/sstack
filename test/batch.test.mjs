// The batch merge queue (Merge queue: batch, the default) and issue #24: a queue entry belongs to
// its PR's own head branch, so closing one PR never closes another.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, ROOT } from './helpers.mjs';
import { parseMergeQueue } from '../lib/settings.mjs';

const ok = (r) => assert.equal(r.code, 0, r.all);
const open = (n, head) => ({ number: n, state: 'OPEN', headRefName: head, files: [] });
const merged = (n, head, files = []) => ({ number: n, state: 'MERGED', headRefName: head, files: files.map((path) => ({ path })) });

// Three sessions. feat-a and feat-b both change README.md; feat-c changes DECISIONS.md.
function three(t, opts) {
  const s = setup(t, opts);
  const wt = {};
  for (const [name, br, file] of [['alpha', 'feat-a', 'README.md'], ['beta', 'feat-b', 'README.md'], ['gamma', 'feat-c', 'DECISIONS.md']]) {
    wt[name] = s.worktree(br);
    ok(s.run(['session', 'start', name, '--thread', `thr-${name}`], { cwd: wt[name] }));
    s.write(file, `${name}\n`, wt[name]);
    s.commit(`${name} edits ${file}`, wt[name]);
  }
  s.gh({ 'view 1': open(1, 'feat-a'), 'view 2': open(2, 'feat-b'), 'view 3': open(3, 'feat-c') });
  return { s, wt };
}

test('batch: PRs with no shared file hold a turn at once; an overlapping PR waits for the earlier one', (t) => {
  const { s, wt } = three(t);
  assert.match(s.run(['queue', 'enter', '--pr', '1'], { cwd: wt.alpha }).out, /It is your turn/);
  assert.match(s.run(['queue', 'enter', '--pr', '2'], { cwd: wt.beta }).out, /Waiting\. Turn: PR #1\./);
  assert.match(s.run(['queue', 'enter', '--pr', '3'], { cwd: wt.gamma }).out, /It is your turn/);
  assert.deepEqual(s.sql("SELECT pr FROM queue WHERE state = 'turn' ORDER BY pr").map((r) => r.pr), [1, 3]);

  const b = s.run(['queue', 'batch']);
  ok(b);
  assert.match(b.out, /Merge queue: batch/);
  assert.match(b.out, /Hold a turn: #1 \(alpha\), #3 \(gamma\)\. Each merges once `sstack queue turn` exits 0\./);
  assert.match(b.out, /#1 then #2 {2}README\.md/);
  assert.match(b.out, /#2 \(beta\) {2}after PR #1 \(README\.md\)/);
  const data = JSON.parse(s.run(['queue', 'batch', '--json']).out);
  assert.deepEqual(data.ready.map((r) => r.pr), [1, 3]);
  assert.deepEqual(data.pairs, [{ first: 1, then: 2, files: ['README.md'] }]);

  const turn2 = s.run(['queue', 'turn', '--pr', '2'], { cwd: wt.beta });
  assert.equal(turn2.code, 3, turn2.all);
  assert.match(turn2.err, /PR #1 has the turn \(session alpha, thread thr-alpha\) and changes the same files: README\.md/);
  ok(s.run(['queue', 'turn', '--pr', '1'], { cwd: wt.alpha }));
  ok(s.run(['queue', 'turn', '--pr', '3'], { cwd: wt.gamma }));
});

test('batch: done takes several PRs; the overlapping PR then holds the turn and must sync before it merges', (t) => {
  const { s, wt } = three(t);
  for (const [pr, w] of [['1', wt.alpha], ['2', wt.beta], ['3', wt.gamma]]) ok(s.run(['queue', 'enter', '--pr', pr], { cwd: w }));
  // PRs 1 and 3 merge back to back, with no sync between them.
  s.git(['merge', '-q', '--no-ff', '-m', 'Merge #1', 'feat-a']);
  s.git(['merge', '-q', '--no-ff', '-m', 'Merge #3', 'feat-c']);
  s.gh({ 'view 1': merged(1, 'feat-a', ['README.md']), 'view 2': open(2, 'feat-b'), 'view 3': merged(3, 'feat-c', ['DECISIONS.md']) });
  const d = s.run(['queue', 'done', '--pr', '1', '--pr', '3'], { cwd: wt.alpha });
  ok(d);
  assert.match(d.out, /PR #1 merged\. Branch feat-a closed out\./);
  assert.match(d.out, /PR #3 merged\. Branch feat-c closed out\./);
  assert.match(d.out, /Turn now: PR #2\./);
  assert.match(d.out, /beta {2}thread thr-beta {2}branch feat-b {2}README\.md/);
  assert.deepEqual(s.sql("SELECT pr, state FROM queue ORDER BY pr").map((r) => `${r.pr} ${r.state}`), ['1 merged', '2 turn', '3 merged']);

  // PR 2 holds the turn, but main changed README.md since feat-b left it: sync first, keep the turn.
  const stale = s.run(['queue', 'turn', '--pr', '2'], { cwd: wt.beta });
  assert.equal(stale.code, 4, stale.all);
  assert.match(stale.err, /main changed README\.md since feat-b left it\. Sync feat-b with main.*You keep the turn\./);
  assert.equal(s.sql('SELECT state FROM queue WHERE pr = 2')[0].state, 'turn');
  s.git(['merge', '-q', '-X', 'ours', '-m', 'sync with main', 'main'], wt.beta);
  ok(s.run(['queue', 'turn', '--pr', '2'], { cwd: wt.beta }));

  s.git(['merge', '-q', '--no-ff', '-m', 'Merge #2', 'feat-b']);
  s.gh({ 'view 2': merged(2, 'feat-b', ['README.md']) });
  const last = s.run(['queue', 'done', '--pr', '2'], { cwd: wt.beta });
  ok(last);
  assert.match(last.out, /No PR holds a turn, so the batch is closed\. Run the full check on main at its head/);
});

test('turn refuses to vouch for a head branch it cannot see', (t) => {
  const s = setup(t);
  ok(s.run(['session', 'start', 'alpha']));
  s.gh({ 'view 7': { ...open(7, 'elsewhere'), headRefOid: 'e'.repeat(40) } }); // the head lives on another machine
  ok(s.run(['queue', 'enter', '--pr', '7', '--as', 'alpha']));
  const r = s.run(['queue', 'turn', '--pr', '7', '--as', 'alpha']);
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /PR #7's head eeeeeeeeee is not in this repo\. Run `git fetch origin elsewhere`.*You keep the turn/);
  s.git(['branch', 'elsewhere']);
  s.gh({ 'view 7': open(7, 'elsewhere') }); // fetched: GitHub's head is here now
  ok(s.run(['queue', 'turn', '--pr', '7', '--as', 'alpha']));
});

test('round 1: an entry the migration left with no branch takes its head from GitHub at its turn, and must sync', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  s.write('README.md', 'alpha\n', a);
  s.commit('alpha edits README', a);
  s.gh({ 'view 5': open(5, 'feat-a') });
  ok(s.run(['queue', 'enter', '--pr', '5', '--as', 'alpha']));
  s.sql('UPDATE queue SET branch_id = NULL, files = NULL WHERE pr = 5'); // what the schema 2 migration leaves
  s.write('README.md', 'main moved\n');
  s.commit('main edits README');
  const r = s.run(['queue', 'turn', '--pr', '5', '--as', 'alpha']);
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /main changed README\.md since feat-a left it/);
  assert.equal(s.sql("SELECT b.branch FROM queue q JOIN branches b ON b.id = q.branch_id WHERE q.pr = 5")[0].branch, 'feat-a');
});

test('round 1: a refresh that finds two turn holders sharing a file sends back the one whose files grew', (t) => {
  const { s, wt } = three(t);
  ok(s.run(['queue', 'enter', '--pr', '1'], { cwd: wt.alpha }));
  ok(s.run(['queue', 'enter', '--pr', '3'], { cwd: wt.gamma }));
  ok(s.run(['queue', 'turn', '--pr', '1'], { cwd: wt.alpha }));
  s.write('README.md', 'gamma too\n', wt.gamma);
  s.commit('gamma grows into README', wt.gamma);
  ok(s.run(['queue', 'batch']));
  assert.deepEqual(s.sql('SELECT pr, state FROM queue ORDER BY pr').map((r) => `${r.pr} ${r.state}`), ['1 turn', '3 waiting']);
  assert.equal(s.run(['queue', 'turn', '--pr', '3'], { cwd: wt.gamma }).code, 3);
});

test('serial: a PR behind the default branch syncs before it merges, even with no shared file', (t) => {
  const s = setup(t, { queue: 'serial' });
  const a = s.worktree('feat-a');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  s.write('README.md', 'alpha\n', a);
  s.commit('alpha', a);
  s.write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n### D-2 · second\n');
  s.commit('main moves on');
  s.gh({ 'view 1': open(1, 'feat-a') });
  ok(s.run(['queue', 'enter', '--pr', '1'], { cwd: a }));
  const r = s.run(['queue', 'turn', '--pr', '1'], { cwd: a });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /main changed DECISIONS\.md since feat-a left it/);
});

test('batch: queue done is all or none: one PR not merged changes nothing', (t) => {
  const { s, wt } = three(t);
  ok(s.run(['queue', 'enter', '--pr', '1'], { cwd: wt.alpha }));
  ok(s.run(['queue', 'enter', '--pr', '3'], { cwd: wt.gamma }));
  s.gh({ 'view 1': merged(1, 'feat-a'), 'view 3': open(3, 'feat-c') });
  const r = s.run(['queue', 'done', '--pr', '1', '--pr', '3'], { cwd: wt.alpha });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /PR #3 is open on GitHub, not merged\. Nothing was changed/);
  assert.deepEqual(s.sql("SELECT pr, state FROM queue ORDER BY pr").map((x) => `${x.pr} ${x.state}`), ['1 turn', '3 turn']);
  assert.equal(s.sql("SELECT state FROM branches WHERE branch = 'feat-a'")[0].state, 'open');
  assert.equal(s.run(['queue', 'turn', '--pr', '1', '--pr', '3'], { cwd: wt.alpha }).code, 1, 'only done takes several PRs');
});

test('batch: many sessions entering at once never give two turns that share a file', async (t) => {
  const s = setup(t);
  const answers = {};
  const wts = [];
  for (let i = 1; i <= 6; i++) {
    const wt = s.worktree(`q${i}`);
    wts.push(wt);
    ok(s.run(['session', 'start', `q${i}`], { cwd: wt }));
    s.write(i % 2 ? 'README.md' : `docs/q${i}.md`, `q${i}\n`, wt); // the odd ones all change README.md
    s.commit(`q${i}`, wt);
    answers[`view ${10 + i}`] = open(10 + i, `q${i}`);
  }
  s.gh(answers);
  const rs = await Promise.all(wts.map((wt, i) => s.start(['queue', 'enter', '--pr', String(11 + i)], { cwd: wt }).done));
  for (const r of rs) assert.equal(r.code, 0, r.all);
  const turns = s.sql("SELECT pr, files FROM queue WHERE state = 'turn'");
  const readme = turns.filter((r) => JSON.parse(r.files).includes('README.md'));
  assert.equal(readme.length, 1, 'exactly one README.md PR holds a turn');
  assert.equal(turns.length, 4, 'the three docs PRs and one README.md PR');
});

test('#24: PRs entered from one checkout keep their own places, claims and numbers when one merges', (t) => {
  const s = setup(t);
  // One session works on a coordinating branch and ships three PRs from its own head branches.
  const lead = s.worktree('coord');
  ok(s.run(['session', 'start', 'alpha'], { cwd: lead }));
  for (const br of ['part-1', 'part-2', 'part-3']) s.git(['branch', br]);
  ok(s.run(['claim', 'client-page'], { cwd: lead }));
  assert.equal(s.run(['take', 'migration'], { cwd: lead }).out.trim(), '0002');
  s.gh({ 'view 1': open(1, 'part-1'), 'view 2': open(2, 'part-2'), 'view 3': open(3, 'part-3') });
  for (const pr of ['1', '2', '3']) ok(s.run(['queue', 'enter', '--pr', pr], { cwd: lead }));
  assert.deepEqual(s.sql('SELECT q.pr, b.branch FROM queue q JOIN branches b ON b.id = q.branch_id ORDER BY q.pr').map((r) => `${r.pr} ${r.branch}`),
    ['1 part-1', '2 part-2', '3 part-3'], 'each entry is filed under its PR\'s head branch');

  s.gh({ 'view 1': merged(1, 'part-1') });
  ok(s.run(['queue', 'done', '--pr', '1'], { cwd: lead }));
  assert.deepEqual(s.sql('SELECT pr, state FROM queue ORDER BY pr').map((r) => `${r.pr} ${r.state}`), ['1 merged', '2 turn', '3 turn']);
  assert.equal(s.sql("SELECT state FROM branches WHERE branch = 'coord'")[0].state, 'open');
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM claims WHERE released_at IS NULL')[0].c, 1, 'the coordinating branch keeps its claim');
  assert.equal(s.sql("SELECT state FROM numbers WHERE kind = 'migration' AND n = 2")[0].state, 'held', 'the number lands only when its PR merges');
});

test('#24: without an answer from GitHub, enter changes nothing; it never guesses the branch from the checkout', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  const r = s.run(['queue', 'enter', '--pr', '5'], { cwd: a });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /Could not read PR #5's head branch from GitHub \(gh\)\. Nothing was changed/);
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM queue')[0].c, 0);
  s.gh({ 'view 5': open(5, 'feat-a'), 'view 6': open(6, 'feat-a') }); // GitHub has one open PR per head; a stale answer says two
  ok(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }));
  const second = s.run(['queue', 'enter', '--pr', '6'], { cwd: a });
  assert.equal(second.code, 4, second.all);
  assert.match(second.err, /Branch feat-a already carries PR #5 in the queue/);
});

test('round 2: turn reads the head commit GitHub would merge, not the local branch', (t) => {
  const s = setup(t);
  const b = s.worktree('feat-b');
  ok(s.run(['session', 'start', 'beta'], { cwd: b }));
  s.write('README.md', 'beta\n', b);
  const pushed = s.commit('beta edits README', b);
  s.gh({ 'view 2': { ...open(2, 'feat-b'), headRefOid: pushed } });
  ok(s.run(['queue', 'enter', '--pr', '2'], { cwd: b }));
  s.write('README.md', 'main moved\n');
  s.commit('main edits README');
  s.git(['merge', '-q', '-X', 'ours', '-m', 'sync, not pushed', 'main'], b);
  const r = s.run(['queue', 'turn', '--pr', '2'], { cwd: b });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /main changed README\.md since feat-b left it.*push/);
  s.gh({ 'view 2': { ...open(2, 'feat-b'), headRefOid: s.git(['rev-parse', 'HEAD'], b) } }); // the push
  ok(s.run(['queue', 'turn', '--pr', '2'], { cwd: b }));
  assert.equal(s.run(['queue', 'turn', '--pr', '2'], { cwd: b, extraEnv: { FAKE_GH: '/nonexistent' } }).code, 1, 'no answer from gh, no go-ahead');
});

test('round 2: queue batch marks a turn holder that must sync first', (t) => {
  const { s, wt } = three(t);
  ok(s.run(['queue', 'enter', '--pr', '1'], { cwd: wt.alpha }));
  s.write('README.md', 'main moved\n');
  s.commit('main edits README');
  const r = s.run(['queue', 'batch']);
  ok(r);
  assert.match(r.out, /Hold a turn: #1 \(alpha, sync first: README\.md\)/);
  assert.deepEqual(JSON.parse(s.run(['queue', 'batch', '--json']).out).ready, [{ pr: 1, session: 'alpha', syncFirst: ['README.md'] }]);
});

test('#24: queue done ends only its own PR, even in a state file that filed two PRs under one branch', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  s.gh({ 'view 5': open(5, 'feat-a'), 'view 6': open(6, 'feat-x') });
  ok(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }));
  ok(s.run(['queue', 'enter', '--pr', '6'], { cwd: a }));
  // What an older sstack wrote: PR 6 filed under feat-a, the branch checked out where it was entered.
  s.sql('DROP INDEX IF EXISTS queue_one_per_branch');
  s.sql("UPDATE queue SET branch_id = (SELECT id FROM branches WHERE branch = 'feat-a') WHERE pr = 6");
  s.gh({ 'view 5': merged(5, 'feat-a'), 'view 6': open(6, 'feat-x') });
  ok(s.run(['queue', 'done', '--pr', '5'], { cwd: a }));
  assert.deepEqual(s.sql('SELECT pr, state FROM queue ORDER BY pr').map((r) => `${r.pr} ${r.state}`), ['5 merged', '6 turn']);
});

test('enter refuses a PR GitHub says is merged or closed, and a head branch another session owns', (t) => {
  const { s, wt } = three(t);
  s.gh({ 'view 1': merged(1, 'feat-a'), 'view 2': open(2, 'feat-a') });
  let r = s.run(['queue', 'enter', '--pr', '1'], { cwd: wt.alpha });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /PR #1 is merged on GitHub\. Only an open PR enters the queue; run `sstack queue done --pr 1`/);
  r = s.run(['queue', 'enter', '--pr', '2'], { cwd: wt.beta });
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /Branch feat-a belongs to session alpha/);
});

test('the Merge queue setting: rules/AGENTS.md says batch; a repo may narrow it to serial, never widen it', (t) => {
  assert.equal(parseMergeQueue(readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8')), 'batch', 'rules/AGENTS.md lost its `- Merge queue:` line');
  assert.equal(parseMergeQueue('- Merge queue: `serial`. One at a time.'), 'serial');
  assert.equal(parseMergeQueue('- Merge queue: fast'), null);

  const s = setup(t, { queue: 'batch' });
  s.write('AGENTS.md', '# repo\n\n- Merge queue: `serial`.\n');
  s.commit('this repo merges one PR at a time');
  const r = s.run(['queue', 'batch']);
  ok(r);
  assert.match(r.out, /Merge queue: serial \(the repo's instruction file\)/);

  const u = setup(t, { queue: 'serial' });
  u.write('AGENTS.md', '# repo\n\n- Merge queue: `batch`.\n');
  u.commit('a repo cannot widen it');
  assert.match(u.run(['queue', 'batch']).out, /Merge queue: serial \(/);
  assert.match(u.run(['queue', 'batch'], { extraEnv: { SSTACK_MERGE_QUEUE: 'batch' } }).out, /Merge queue: batch \(SSTACK_MERGE_QUEUE\)/);
});

test('a state file from before batch mode migrates: one turn index gone, every old binding dropped', (t) => {
  const s = setup(t);
  ok(s.run(['session', 'start', 'alpha']));
  s.sql("INSERT INTO branches(repo_id, session_id, branch, state, pr) VALUES (1, 1, 'coord', 'open', 2)");
  s.sql('DROP INDEX queue_one_per_branch');
  s.sql("CREATE UNIQUE INDEX queue_one_turn ON queue(repo_id) WHERE state = 'turn'");
  s.sql("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
  const b = s.sql("SELECT id FROM branches WHERE branch = 'coord'")[0].id;
  s.sql("INSERT INTO queue(repo_id, pr, branch_id, session_id, state, entered_at) VALUES (1, 1, ?, 1, 'turn', '2026-01-01'), (1, 2, ?, 1, 'waiting', '2026-01-02')", b, b);
  ok(s.run(['status']));
  assert.equal(s.sql("SELECT value FROM meta WHERE key = 'schema_version'")[0].value, '2');
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'queue_one_turn'")[0].c, 0);
  assert.deepEqual(s.sql('SELECT pr, branch_id FROM queue ORDER BY pr').map((r) => `${r.pr} ${r.branch_id}`), ['1 null', '2 null'], 'an old binding was a guess');
});

test('round 2: the gate reads the files of the head GitHub would merge, not the local branch', (t) => {
  const { s, wt } = three(t);
  ok(s.run(['queue', 'enter', '--pr', '1'], { cwd: wt.alpha }));
  ok(s.run(['queue', 'enter', '--pr', '3'], { cwd: wt.gamma }));
  // A teammate pushed a README.md change to PR 3; this machine's feat-c does not have it.
  s.write('README.md', 'pushed from elsewhere\n', wt.gamma);
  const pushed = s.commit('teammate edits README', wt.gamma);
  s.git(['reset', '-q', '--hard', 'HEAD~1'], wt.gamma);
  s.gh({ 'view 3': { ...open(3, 'feat-c'), headRefOid: pushed } });
  ok(s.run(['queue', 'turn', '--pr', '1'], { cwd: wt.alpha }));
  const r = s.run(['queue', 'turn', '--pr', '3'], { cwd: wt.gamma });
  assert.equal(r.code, 3, r.all);
  assert.match(r.err, /PR #3's head now changes README\.md, which PR #1 also changes, and PR #1 holds a turn\. PR #3 waits again/);
  assert.equal(s.sql('SELECT state FROM queue WHERE pr = 3')[0].state, 'waiting');
  s.gh({ 'view 1': { ...open(1, 'feat-a'), headRefOid: null } });
  assert.equal(s.run(['queue', 'turn', '--pr', '1'], { cwd: wt.alpha }).code, 1, 'a view with no head commit is no answer');
});

test('round 2: the gate refuses while the default branch here is behind origin', (t) => {
  const s = setup(t, { init: false });
  const bare = `${s.base}/origin.git`;
  s.git(['init', '-q', '--bare', '-b', 'main', bare], s.base);
  s.git(['remote', 'add', 'origin', bare]);
  s.git(['push', '-q', 'origin', 'main']);
  s.git(['fetch', '-q', 'origin']);
  ok(s.run(['init']));
  const b = s.worktree('feat-b');
  ok(s.run(['session', 'start', 'beta'], { cwd: b }));
  s.write('README.md', 'beta\n', b);
  s.commit('beta edits README', b);
  s.prs({ 2: 'feat-b' });
  ok(s.run(['queue', 'enter', '--pr', '2'], { cwd: b }));
  ok(s.run(['queue', 'turn', '--pr', '2'], { cwd: b }));
  const other = `${s.base}/other`;
  s.git(['clone', '-q', bare, other], s.base);
  s.write('README.md', 'merged elsewhere\n', other);
  s.commit('another PR merged on GitHub', other);
  s.git(['push', '-q', 'origin', 'main'], other);
  const r = s.run(['queue', 'turn', '--pr', '2'], { cwd: b });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /origin\/main here is behind main on origin\. Run `git fetch origin main`/);
  s.git(['fetch', '-q', 'origin']);
  const after = s.run(['queue', 'turn', '--pr', '2'], { cwd: b });
  assert.equal(after.code, 4, after.all);
  assert.match(after.err, /origin\/main changed README\.md since feat-b left it/);
});

test('round 2: an old entry filed under the wrong branch keeps its place when that branch ends', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  s.git(['branch', 'feat-x']);
  s.prs({ 6: 'feat-x' });
  ok(s.run(['queue', 'enter', '--pr', '6'], { cwd: a }));
  // What schema 1 wrote: PR 6 filed under feat-a, the checkout it was entered from.
  s.sql('DROP INDEX queue_one_per_branch');
  s.sql("CREATE UNIQUE INDEX queue_one_turn ON queue(repo_id) WHERE state = 'turn'");
  s.sql("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
  s.sql("UPDATE queue SET branch_id = (SELECT id FROM branches WHERE branch = 'feat-a') WHERE pr = 6");
  s.sql("UPDATE branches SET pr = 6 WHERE branch = 'feat-a'");
  s.sql("UPDATE branches SET pr = NULL WHERE branch = 'feat-x'");
  s.git(['worktree', 'remove', '--force', a]);
  s.git(['branch', '-D', 'feat-a']);
  ok(s.run(['status'])); // migrates, then finds feat-a gone
  assert.equal(s.sql("SELECT state FROM branches WHERE branch = 'feat-a'")[0].state, 'gone');
  assert.equal(s.sql('SELECT state FROM queue WHERE pr = 6')[0].state, 'turn', 'PR 6 keeps its place');
  ok(s.run(['queue', 'turn', '--pr', '6', '--as', 'alpha']));
  assert.equal(s.sql('SELECT b.branch FROM queue q JOIN branches b ON b.id = q.branch_id WHERE q.pr = 6')[0].branch, 'feat-x');
});

test('round 3: between gates a file list only grows, so a stale local branch never hides a file the gate saw', (t) => {
  const { s, wt } = three(t);
  // A teammate pushed a DECISIONS.md change to PR 1; this machine's feat-a does not have it.
  s.write('DECISIONS.md', 'pushed from elsewhere\n', wt.alpha);
  const pushed = s.commit('teammate edits DECISIONS', wt.alpha);
  s.git(['reset', '-q', '--hard', 'HEAD~1'], wt.alpha);
  s.gh({ 'view 1': { ...open(1, 'feat-a'), headRefOid: pushed } });
  ok(s.run(['queue', 'enter', '--pr', '1'], { cwd: wt.alpha }));
  ok(s.run(['queue', 'turn', '--pr', '1'], { cwd: wt.alpha }));
  assert.match(s.run(['queue', 'enter', '--pr', '3'], { cwd: wt.gamma }).out, /Waiting\. Turn: PR #1\./);
  ok(s.run(['queue', 'batch'])); // refreshes from the local branches
  assert.deepEqual(JSON.parse(s.sql('SELECT files FROM queue WHERE pr = 1')[0].files), ['DECISIONS.md', 'README.md']);
  assert.equal(s.sql('SELECT state FROM queue WHERE pr = 3')[0].state, 'waiting');
  assert.equal(s.run(['queue', 'turn', '--pr', '3'], { cwd: wt.gamma }).code, 3);
});

test('round 3: a closed PR never ends a branch that now carries a newer PR from the same head', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  ok(s.run(['session', 'start', 'alpha'], { cwd: a }));
  s.write('README.md', 'alpha\n', a);
  s.commit('alpha edits README', a);
  s.prs({ 5: 'feat-a' });
  ok(s.run(['queue', 'enter', '--pr', '5'], { cwd: a }));
  s.sql('UPDATE queue SET branch_id = NULL, files = NULL WHERE pr = 5'); // what the schema 2 migration leaves
  // PR 5 is closed and the same head opens PR 7.
  s.gh({ 'view 5': { number: 5, state: 'CLOSED', headRefName: 'feat-a', files: [] } });
  s.prs({ 7: 'feat-a' });
  ok(s.run(['queue', 'enter', '--pr', '7'], { cwd: a }));
  ok(s.run(['claim', 'client-page'], { cwd: a }));
  s.sql('UPDATE queue SET checked_at = NULL');
  ok(s.run(['queue', 'batch']));
  assert.equal(s.sql("SELECT state FROM branches WHERE branch = 'feat-a'")[0].state, 'open');
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM claims WHERE released_at IS NULL')[0].c, 1, 'PR 7 keeps its claim');
  assert.deepEqual(s.sql('SELECT pr, state FROM queue ORDER BY pr').map((r) => `${r.pr} ${r.state}`), ['5 left', '7 turn']);
});
