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
function fixture({ earlyFiles = {}, mainFiles, current, prs }) {
  const base = mk();
  const origin = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  const work = path.join(base, 'work');
  git(base, 'init', '--bare', '-b', 'main', origin);
  git(base, 'clone', origin, seed);
  put(seed, { '.sstack/shared.json': JSON.stringify(CONFIG), 'db/0001_init.sql': '', ...earlyFiles });
  git(seed, 'checkout', '-b', 'main');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'early');
  const earlySha = git(seed, 'rev-parse', 'HEAD');
  put(seed, mainFiles);
  git(seed, 'add', '-A');
  git(seed, 'commit', '--allow-empty', '-m', 'main');
  git(seed, 'push', 'origin', 'main');
  const mainSha = git(seed, 'rev-parse', 'HEAD');

  const api = [];
  for (const pr of prs) {
    git(seed, 'checkout', '-q', pr.from ?? 'main');
    git(seed, 'checkout', '-q', '-b', pr.ref);
    if (pr.from === undefined) git(seed, 'reset', '-q', '--hard', pr.forkAt === 'early' ? earlySha : mainSha);
    put(seed, pr.files);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-m', pr.ref);
    git(seed, 'push', 'origin', pr.ref);
    api.push({ number: pr.number, base: { ref: pr.base ?? 'main' }, head: { ref: pr.ref, sha: git(seed, 'rev-parse', 'HEAD') } });
  }
  git(base, 'clone', origin, work);
  git(work, 'checkout', '-q', '-b', current.ref);
  put(work, current.files);
  api.push({ number: current.number, base: { ref: 'main' }, head: { ref: current.ref, sha: 'unused' } });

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
