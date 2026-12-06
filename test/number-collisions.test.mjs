import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'checks', 'number-collisions.mjs');
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};
delete ENV.GITHUB_EVENT_PATH;
delete ENV.GITHUB_REPOSITORY;

const CONFIG = {
  version: 1,
  numbers: {
    migration: { dir: 'db', file: '^(\\d{4})_[\\w-]+\\.sql$', print: '%04d' },
    decision: { path: 'docs/DECISIONS.md', line: '^### D-(\\d+[a-z]?) ·', print: 'D-%d' },
  },
};

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'numcol-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function put(root, files) {
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), body);
  }
}
const run = (args, opts = {}) =>
  spawnSync('node', [CHECK, ...args], { encoding: 'utf8', env: { ...ENV, ...opts.env } });

const dirs = [];
const mk = () => { const d = tmp(); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function inTreeRepo(files) {
  const root = mk();
  put(root, { '.sstack/shared.json': JSON.stringify(CONFIG), ...files });
  return root;
}

test('in-tree: two files with one number in a dir kind fail', () => {
  const root = inTreeRepo({ 'db/0001_init.sql': '', 'db/0002_a.sql': '', 'db/0002_b.sql': '' });
  const r = run(['--root', root]);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /db\/0002_a\.sql/);
  assert.match(r.stderr, /db\/0002_b\.sql/);
});

test('in-tree: two headings with one number in a path kind fail', () => {
  const root = inTreeRepo({ 'docs/DECISIONS.md': '### D-1 · one\n### D-2 · two\n### D-2 · other\n' });
  const r = run(['--root', root]);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /DECISIONS\.md:2/);
  assert.match(r.stderr, /DECISIONS\.md:3/);
});

test('in-tree: distinct numbers pass, and 452a is not 452', () => {
  const root = inTreeRepo({ 'db/0001_a.sql': '', 'db/0002_b.sql': '', 'docs/DECISIONS.md': '### D-452 · x\n### D-452a · y\n' });
  const r = run(['--root', root]);
  assert.equal(r.status, 0, r.stderr);
});

test('bad args print the usage line and exit 1', () => {
  const r = run(['--nope']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: node checks\/number-collisions\.mjs/);
});

// Open-PR fixture. A bare origin holds main and every PR head. `work` is the checkout of the current PR.
// PR options: base, from, forkAt, headRef (what the API says, if not the branch name), headRepo (a fork),
// badSha (the API sha is not fetchable), pullFiles (refs/pull/N/head holds a commit with these files),
// rename [from, to] (a last commit on the head, after other PRs were cut from it).
// Current PR option: commits (a list of file sets committed on the branch before `files`).
// Fixture options: config, mainLater (files that land on main after `work` was checked out).
function fixture({ config = CONFIG, earlyFiles = {}, mainFiles, mainLater, current, prs }) {
  const base = mk();
  const origin = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  const work = path.join(base, 'work');
  git(base, 'init', '--bare', '-b', 'main', origin);
  git(base, 'clone', origin, seed);
  put(seed, { '.sstack/shared.json': JSON.stringify(config), 'db/0001_init.sql': '', ...earlyFiles });
  git(seed, 'checkout', '-b', 'main');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'early');
  const earlySha = git(seed, 'rev-parse', 'HEAD');
  put(seed, mainFiles);
  git(seed, 'add', '-A');
  git(seed, 'commit', '--allow-empty', '-m', 'main');
  git(seed, 'push', 'origin', 'main');
  const mainSha = git(seed, 'rev-parse', 'HEAD');

  const apiPr = (pr, sha) => ({
    number: pr.number,
    base: { ref: pr.base ?? 'main', ...(pr.headRepo !== undefined ? { repo: { full_name: 'o/r' } } : {}) },
    // headRepo: a fork's name, or null for a deleted fork (the API sends head.repo: null)
    head: { ref: pr.headRef ?? pr.ref, sha, ...(pr.headRepo !== undefined ? { repo: pr.headRepo === null ? null : { full_name: pr.headRepo } } : {}) },
  });
  const api = [];
  for (const pr of prs) {
    git(seed, 'checkout', '-q', pr.from ?? 'main');
    git(seed, 'checkout', '-q', '-b', pr.ref);
    if (pr.from === undefined) git(seed, 'reset', '-q', '--hard', pr.forkAt === 'early' ? earlySha : mainSha);
    put(seed, pr.files);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-m', pr.ref);
    git(seed, 'push', 'origin', pr.ref);
    const sha = git(seed, 'rev-parse', 'HEAD');
    if (pr.pullFiles) {
      git(seed, 'checkout', '-q', '-b', `pull${pr.number}`, `${pr.ref}~1`);
      put(seed, pr.pullFiles);
      git(seed, 'add', '-A');
      git(seed, 'commit', '-m', `pull ${pr.number}`);
      git(seed, 'push', 'origin', `pull${pr.number}:refs/pull/${pr.number}/head`);
    }
    api.push(apiPr(pr, pr.badSha ? '1'.repeat(40) : sha));
  }
  prs.forEach((pr, i) => {
    if (!pr.rename) return;
    git(seed, 'checkout', '-q', pr.ref);
    git(seed, 'mv', ...pr.rename);
    git(seed, 'commit', '-m', `rename on ${pr.ref}`);
    git(seed, 'push', 'origin', pr.ref);
    api[i] = apiPr(pr, git(seed, 'rev-parse', 'HEAD'));
  });
  git(base, 'clone', origin, work);
  git(work, 'checkout', '-q', '-b', current.ref, ...(current.base ? [`origin/${current.base}`] : []));
  for (const files of current.commits ?? []) {
    put(work, files);
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'work');
  }
  put(work, current.files ?? {});
  api.push(apiPr(current, git(work, 'rev-parse', 'HEAD'))); // the PR head, as GitHub reports it
  if (mainLater) {
    git(seed, 'checkout', '-q', 'main');
    put(seed, mainLater);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-m', 'main moved');
    git(seed, 'push', 'origin', 'main');
  }

  const json = path.join(base, 'pulls.json');
  fs.writeFileSync(json, JSON.stringify(api));
  const gh = path.join(base, 'fake-gh.sh');
  fs.writeFileSync(gh, `#!/bin/sh\ncat "${json}"\n`, { mode: 0o755 });
  const check = () =>
    run(['--root', work, '--open-prs', '--pr', String(current.number), '--repo', 'o/r'], { env: { SSTACK_GH: gh } });
  return { work, check, mainSha };
}

test('open PRs: two heads adding one number under different names fail', () => {
  const f = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'cur', files: { 'db/0002_cur.sql': '' } },
    prs: [{ number: 11, ref: 'other', files: { 'db/0002_other.sql': '' } }],
  });
  const r = f.check();
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /PR #11/);
  assert.match(r.stderr, /db\/0002_cur\.sql/);
  assert.match(r.stderr, /db\/0002_other\.sql/);
  assert.match(r.stderr, /ledger keeps the number/);
});

test('open PRs: the same name on a stacked head passes', () => {
  const f = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'cur', files: { 'db/0002_cur.sql': '' } },
    prs: [{ number: 12, ref: 'stack', base: 'cur', files: { 'db/0002_cur.sql': '', 'db/0003_next.sql': '' } }],
  });
  const r = f.check();
  assert.equal(r.status, 0, r.stderr);
});

test('open PRs: a stacked head with a different name is skipped too', () => {
  const f = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'cur', files: { 'db/0002_cur.sql': '' } },
    prs: [{ number: 12, ref: 'stack', base: 'cur', files: { 'db/0002_renamed.sql': '' } }],
  });
  assert.equal(f.check().status, 0);
});

test('open PRs: an old head whose number main already moved past passes', () => {
  // main has moved on to 0003. The old "[do not merge]" PR forked before that and still carries 0002_old.sql,
  // which is on main under the same name. The current PR adds 0004.
  const f = fixture({
    earlyFiles: { 'db/0002_old.sql': '' },
    mainFiles: { 'db/0003_new.sql': '' },
    current: { number: 10, ref: 'cur', files: { 'db/0004_cur.sql': '' } },
    prs: [{ number: 13, ref: 'old-dnm', forkAt: 'early', files: { 'notes.txt': 'old work' } }],
  });
  // The old head also drops 0003 (it never had it): it adds nothing relative to main.
  const r = f.check();
  assert.equal(r.status, 0, r.stderr);
});

test('open PRs: a number only on an old head, below main\'s highest, does not fail a PR that uses a higher number', () => {
  const f = fixture({
    mainFiles: { 'db/0003_new.sql': '' },
    current: { number: 10, ref: 'cur', files: { 'db/0004_cur.sql': '' } },
    prs: [{ number: 14, ref: 'gap', files: { 'db/0002_gap.sql': '' } }],
  });
  assert.equal(f.check().status, 0);
});

test('open PRs: a collision on the second page of open PRs is found', () => {
  const f = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'cur', files: { 'db/0002_cur.sql': '' } },
    prs: [{ number: 11, ref: 'other', files: { 'db/0002_other.sql': '' } }],
  });
  // Page 1: 100 PRs stacked on this one (skipped without a fetch). Page 2: the real list.
  const pulls = JSON.parse(fs.readFileSync(path.join(path.dirname(f.work), 'pulls.json'), 'utf8'));
  const filler = Array.from({ length: 100 }, (_, i) => ({ number: 1000 + i, base: { ref: 'cur' }, head: { ref: `f${i}`, sha: 'x' } }));
  const dir = path.dirname(f.work);
  fs.writeFileSync(path.join(dir, 'page1.json'), JSON.stringify(filler));
  fs.writeFileSync(path.join(dir, 'page2.json'), JSON.stringify(pulls));
  const gh = path.join(dir, 'paged-gh.sh');
  fs.writeFileSync(gh, `#!/bin/sh\ncase "$2" in *page=1) cat "${dir}/page1.json" ;; *page=2) cat "${dir}/page2.json" ;; *) echo '[]' ;; esac\n`, { mode: 0o755 });
  const r = run(['--root', f.work, '--open-prs', '--pr', '10', '--repo', 'o/r'], { env: { SSTACK_GH: gh } });
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /PR #11/);
});

// ---- break-it round 1 ----

test('B1: a fork PR whose head branch is named like the base is not stacked', () => {
  const f = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'feat', files: { 'db/0002_feat.sql': '' } },
    prs: [{ number: 20, ref: 'fork-main', headRef: 'main', headRepo: 'alice/r', files: { 'db/0002_fork.sql': '' } }],
  });
  const r = f.check();
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /PR #20/);
  // and the other way: this PR is the fork, with head branch "main"
  const g = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'mine', headRef: 'main', headRepo: 'alice/r', files: { 'db/0002_mine.sql': '' } },
    prs: [{ number: 11, ref: 'other', files: { 'db/0002_other.sql': '' } }],
  });
  const r2 = g.check();
  assert.equal(r2.status, 4, r2.stderr);
  assert.match(r2.stderr, /PR #11/);
});

test('B2: a PR that collides with a PR already merged to the base fails on an old checkout', () => {
  const f = fixture({
    mainFiles: {},
    mainLater: { 'db/0002_pr9.sql': '' },
    current: { number: 10, ref: 'cur', files: { 'db/0002_pr10.sql': '' } },
    prs: [],
  });
  assert.equal(run(['--root', f.work]).status, 0, 'in-tree mode cannot see it');
  const r = f.check();
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /db\/0002_pr9\.sql/);
  assert.match(r.stderr, /db\/0002_pr10\.sql/);
  assert.match(r.stderr, /moved/);
});

test('B3: a non-ASCII file name on another head is still read', () => {
  const config = { version: 1, numbers: { migration: { dir: 'db', file: '^(\\d{4})_.+\\.sql$' } } };
  const f = fixture({
    config,
    mainFiles: {},
    current: { number: 10, ref: 'cur', files: { 'db/0002_cur.sql': '' } },
    prs: [{ number: 11, ref: 'other', files: { 'db/0002_caf\u00e9.sql': '' } }],
  });
  const r = f.check();
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /PR #11/);
});

test('B4: a fork PR whose sha cannot be fetched is read from its pull ref, not a same-named branch', () => {
  const f = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'cur', files: { 'db/0002_cur.sql': '' } },
    prs: [{
      number: 20, ref: 'topic', headRepo: 'alice/r', badSha: true,
      files: { 'db/0005_innocent.sql': '' }, pullFiles: { 'db/0002_fork.sql': '' },
    }],
  });
  const r = f.check();
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /PR #20/);
  assert.match(r.stderr, /db\/0002_fork\.sql/);
});

test('B5: a directory on another head is not a file', () => {
  const f = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'cur', files: { 'db/0002_cur.sql': '' } },
    prs: [{ number: 11, ref: 'other', files: { 'db/0002_subdir.sql/keep': '' } }],
  });
  const r = f.check();
  assert.equal(r.status, 0, r.stderr);
});

test('B6: a stack deeper than one hop is skipped, from the bottom and from the top', () => {
  const down = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'a', files: { 'db/0002_a.sql': '' } },
    prs: [
      { number: 11, ref: 'b', base: 'a', files: { 'db/0002_a.sql': '' } },
      { number: 12, ref: 'c', base: 'b', files: { 'db/0002_c.sql': '' } },
    ],
  });
  const r = down.check();
  assert.equal(r.status, 0, r.stderr);
  // c is cut from b, b from a; a is then renamed, so a's head holds key 2 under a new name.
  const up = fixture({
    mainFiles: {},
    current: { number: 12, ref: 'c', base: 'b', files: { 'db/0004_c.sql': '' } },
    prs: [
      { number: 10, ref: 'a', files: { 'db/0002_a.sql': '' }, rename: ['db/0002_a.sql', 'db/0004_a_v2.sql'] },
      { number: 11, ref: 'b', base: 'a', from: 'a', files: { 'db/0003_b.sql': '' } },
    ],
  });
  const r2 = up.check();
  assert.equal(r2.status, 0, r2.stderr);
  // a sibling on main is still compared
  const side = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'a', files: { 'db/0002_a.sql': '' } },
    prs: [{ number: 13, ref: 'side', files: { 'db/0002_side.sql': '' } }],
  });
  assert.equal(side.check().status, 4);
});

test('B7: a heading edited on the base does not make old PRs look like they add that number', () => {
  const f = fixture({
    earlyFiles: { 'docs/DECISIONS.md': '### D-2 \u00b7 Auth flow\n' },
    mainFiles: { 'docs/DECISIONS.md': '### D-2 \u00b7 Auth flow (updated)\n' },
    current: { number: 10, ref: 'cur', files: { 'docs/DECISIONS.md': '### D-2 \u00b7 Auth flow (final)\n' } },
    prs: [{ number: 13, ref: 'old', forkAt: 'early', files: { 'notes.txt': 'old work' } }],
  });
  const r = f.check();
  assert.equal(r.status, 0, r.stderr);
});

// ---- break-it round 2 ----

test('R2-1: a deleted fork (head.repo null) whose head ref is named like the base is not stacked, both ways', () => {
  const f = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'feat', files: { 'db/0002_feat.sql': '' } },
    prs: [{
      number: 20, ref: 'gone', headRef: 'main', headRepo: null, badSha: true,
      files: { 'db/0005_innocent.sql': '' }, pullFiles: { 'db/0002_fork.sql': '' },
    }],
  });
  const r = f.check();
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /PR #20/);
  assert.match(r.stderr, /db\/0002_fork\.sql/);
  const g = fixture({
    mainFiles: {},
    current: { number: 10, ref: 'mine', headRef: 'main', headRepo: null, files: { 'db/0002_mine.sql': '' } },
    prs: [{ number: 11, ref: 'other', files: { 'db/0002_other.sql': '' } }],
  });
  const r2 = g.check();
  assert.equal(r2.status, 4, r2.stderr);
  assert.match(r2.stderr, /PR #11/);
});

const DECISIONS_EARLY = { 'docs/DECISIONS.md': '### D-2 \u00b7 Auth flow\n' };
const CLARIFIED = { 'docs/DECISIONS.md': '### D-2 \u00b7 Auth flow (clarified)\n' };
const rebase = (work) => { git(work, 'fetch', '-q', 'origin', 'main'); git(work, 'rebase', '-q', 'FETCH_HEAD'); };

test('R2-2: a heading edit on a fresh one-commit or two-commit branch passes, before and after a rebase', () => {
  for (const commits of [[CLARIFIED], [{ 'README.md': 'a' }, CLARIFIED]]) {
    const fresh = fixture({
      earlyFiles: DECISIONS_EARLY, mainFiles: {},
      current: { number: 10, ref: 'cur', commits },
      prs: [],
    });
    const r = fresh.check();
    assert.equal(r.status, 0, `${commits.length} commits: ${r.stderr}`);
    const moved = fixture({
      earlyFiles: DECISIONS_EARLY, mainFiles: {}, mainLater: { 'notes.txt': 'x' },
      current: { number: 10, ref: 'cur', commits },
      prs: [],
    });
    rebase(moved.work);
    const r2 = moved.check();
    assert.equal(r2.status, 0, `${commits.length} commits, rebased: ${r2.stderr}`);
  }
});

test('R2-3: a README-only PR never fails, whatever the base does to a heading', () => {
  const f = fixture({
    earlyFiles: DECISIONS_EARLY, mainFiles: {},
    mainLater: { 'docs/DECISIONS.md': '### D-2 \u00b7 Auth flow (reworded on main)\n' },
    current: { number: 10, ref: 'cur', commits: [{ 'README.md': 'a' }], files: { 'README.md': 'b' } },
    prs: [],
  });
  const r = f.check();
  assert.equal(r.status, 0, r.stderr);
});

test('R2-2: a CI merge commit (two parents) reads the first parent as the prior base', () => {
  const mk2 = (mainLater) => {
    const f = fixture({
      earlyFiles: DECISIONS_EARLY, mainFiles: {}, mainLater,
      current: { number: 10, ref: 'cur', commits: [{ 'README.md': 'a' }, CLARIFIED, { 'db/0002_pr10.sql': '' }].slice(0, mainLater['db/0002_pr9.sql'] === undefined ? 2 : 3) },
      prs: [],
    });
    git(f.work, 'checkout', '-q', '-b', 'merge', 'origin/main');
    git(f.work, 'merge', '--no-ff', '-q', '-m', 'merge', 'cur');
    return f;
  };
  // the base moved on and rewords the heading: a heading edit still adds nothing
  const ok = mk2({ 'docs/DECISIONS.md': '### D-2 \u00b7 Auth flow (reworded on main)\n' });
  const r = ok.check();
  assert.equal(r.status, 0, r.stderr);
  // the base moved on and took 0002 under another name: this PR's 0002 clashes with it
  const bad = mk2({ 'db/0002_pr9.sql': '' });
  const r2 = bad.check();
  assert.equal(r2.status, 4, r2.stderr);
  assert.match(r2.stderr, /db\/0002_pr9\.sql/);
  assert.match(r2.stderr, /db\/0002_pr10\.sql/);
});

test('R2-2: a shallow CI checkout of a merge commit fetches the first parent; a shallow non-merge checkout warns and checks nothing it cannot know', () => {
  const f = fixture({
    earlyFiles: DECISIONS_EARLY, mainFiles: {},
    mainLater: { 'docs/DECISIONS.md': '### D-2 \u00b7 Auth flow (reworded on main)\n', 'db/0002_pr9.sql': '' },
    current: { number: 10, ref: 'cur', commits: [{ 'README.md': 'a' }, CLARIFIED, { 'db/0002_pr10.sql': '' }] },
    prs: [],
  });
  const origin = git(f.work, 'remote', 'get-url', 'origin');
  const shallowOf = (branch) => {
    const dir = path.join(path.dirname(f.work), `shallow-${branch}`);
    git(path.dirname(f.work), 'clone', '-q', '--depth', '1', '--no-local', '-b', branch, `file://${f.work}`, dir);
    git(dir, 'remote', 'set-url', 'origin', origin);
    return dir;
  };
  git(f.work, 'checkout', '-q', '-b', 'merge', 'origin/main');
  git(f.work, 'merge', '--no-ff', '-q', '-m', 'merge', 'cur');
  const gh = path.join(path.dirname(f.work), 'fake-gh.sh');
  const go = (root) => run(['--root', root, '--open-prs', '--pr', '10', '--repo', 'o/r'], { env: { SSTACK_GH: gh } });
  const r = go(shallowOf('merge'));
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /db\/0002_pr9\.sql/);
  assert.doesNotMatch(r.stderr, /D-2/);
  const r2 = go(shallowOf('cur'));
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stderr, /moved-base check is skipped/);
});

test('R3-1: a head that ends in a merge from main still counts its own numbers', () => {
  const base = mk();
  const origin = path.join(base, 'origin.git'), seed = path.join(base, 'seed'), work = path.join(base, 'work');
  git(base, 'init', '--bare', '-b', 'main', origin);
  git(base, 'clone', origin, seed);
  put(seed, { '.sstack/shared.json': JSON.stringify(CONFIG), 'db/0001_init.sql': '' });
  git(seed, 'checkout', '-b', 'main'); git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'init'); git(seed, 'push', 'origin', 'main');
  git(seed, 'checkout', '-q', '-b', 'other'); put(seed, { 'db/0002_other.sql': '' }); git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'other'); git(seed, 'push', 'origin', 'other');
  const otherSha = git(seed, 'rev-parse', 'HEAD');
  git(base, 'clone', origin, work);
  git(work, 'checkout', '-q', '-b', 'feat'); put(work, { 'db/0002_feat.sql': '' }); git(work, 'add', '-A'); git(work, 'commit', '-m', 'feat');
  // main moves, and the PR branch takes it with a merge ("Update branch", or git pull): HEAD's first parent is the PR's own commit.
  git(seed, 'checkout', '-q', 'main'); put(seed, { 'README.md': 'x' }); git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'main moves'); git(seed, 'push', 'origin', 'main');
  git(work, 'fetch', '-q', 'origin'); git(work, 'merge', '-q', '--no-edit', 'origin/main');
  const api = [
    { number: 10, base: { ref: 'main' }, head: { ref: 'feat', sha: git(work, 'rev-parse', 'HEAD') } },
    { number: 20, base: { ref: 'main' }, head: { ref: 'other', sha: otherSha } },
  ];
  const json = path.join(base, 'pulls.json');
  fs.writeFileSync(json, JSON.stringify(api));
  const gh = path.join(base, 'fake-gh.sh');
  fs.writeFileSync(gh, `#!/bin/sh\ncat "${json}"\n`, { mode: 0o755 });
  const r = run(['--root', work, '--open-prs', '--pr', '10', '--repo', 'o/r'], { env: { SSTACK_GH: gh } });
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /PR #20/);
});

test('R3-2: a "parent " line in a commit message is not read as a parent', () => {
  const base = mk();
  const origin = path.join(base, 'origin.git'), seed = path.join(base, 'seed'), work = path.join(base, 'work');
  git(base, 'init', '--bare', '-b', 'main', origin);
  git(base, 'clone', origin, seed);
  put(seed, { '.sstack/shared.json': JSON.stringify(CONFIG), 'db/0001_init.sql': '' });
  git(seed, 'checkout', '-b', 'main'); git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'init'); git(seed, 'push', 'origin', 'main');
  git(seed, 'checkout', '-q', '-b', 'other'); put(seed, { 'db/0002_other.sql': '' }); git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'other'); git(seed, 'push', 'origin', 'other');
  const otherSha = git(seed, 'rev-parse', 'HEAD');
  git(base, 'clone', origin, work);
  git(work, 'checkout', '-q', '-b', 'feat');
  put(work, { 'db/0002_feat.sql': '' }); git(work, 'add', '-A'); git(work, 'commit', '-m', 'add 0002');
  put(work, { 'README.md': 'docs' }); git(work, 'add', '-A'); git(work, 'commit', '-m', 'docs\n\nparent issue: #42');
  const api = [
    { number: 10, base: { ref: 'main' }, head: { ref: 'feat', sha: git(work, 'rev-parse', 'HEAD') } },
    { number: 20, base: { ref: 'main' }, head: { ref: 'other', sha: otherSha } },
  ];
  const json = path.join(base, 'pulls.json');
  fs.writeFileSync(json, JSON.stringify(api));
  const gh = path.join(base, 'fake-gh.sh');
  fs.writeFileSync(gh, `#!/bin/sh\ncat "${json}"\n`, { mode: 0o755 });
  const r = run(['--root', work, '--open-prs', '--pr', '10', '--repo', 'o/r'], { env: { SSTACK_GH: gh } });
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /PR #20/);
});
