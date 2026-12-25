// Test helpers. Every repo, state dir and fake lives in a fresh temp folder that the test removes.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const BIN = join(ROOT, 'bin', 'sstack');

export const DATA = {
  version: 1,
  check: { command: 'true', timeoutMinutes: 45 },
  numbers: {
    migration: { dir: 'db', file: '^(\\d{4})_[\\w-]+\\.sql$', print: '%04d' },
    decision: { path: 'DECISIONS.md', line: '^### D-(\\d+[a-z]?) ·', print: 'D-%d' },
  },
  areas: {
    'client-page': { mode: 'one', paths: ['app/clients/[id]/**'] },
    lockfile: { mode: 'many', paths: ['pnpm-lock.yaml'], onConflict: 'Regenerate with pnpm install.' },
  },
};

const FAKE_GH = `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, a.join(' ') + '\\n');
let data = {};
try { data = JSON.parse(fs.readFileSync(process.env.FAKE_GH, 'utf8')); } catch {}
// The repo gh would pick for the folder.
if (a[0] === 'browse') { if (data.browse === null) process.exit(1); process.stdout.write((data.browse || 'https://github.com/o/r') + '\\n'); process.exit(0); }
// One request for many branches: each alias bN gets the answer 'list <branch>' has, or null when there is
// none (GitHub then reports an error, and gh exits 1). 'graphql' answers the whole request: { body, exit }.
if (a[0] === 'api' && a[1] === 'graphql') {
  if (data.graphql) { process.stdout.write(data.graphql.body); process.exit(data.graphql.exit); }
  const vars = {};
  a.forEach((x, i) => { if (a[i - 1] === '-f') vars[x.slice(0, x.indexOf('='))] = x.slice(x.indexOf('=') + 1); });
  const answer = {};
  for (const [, alias, name] of vars.query.matchAll(/(\\w+):repository\\([^{]*\\{pullRequests\\(headRefName:\\$(\\w+)/g)) {
    const list = data['list ' + vars[name]];
    answer[alias] = list ? { pullRequests: { nodes: list } } : null;
  }
  const failed = Object.values(answer).includes(null);
  process.stdout.write(JSON.stringify({ data: answer, ...(failed ? { errors: [{ message: 'fake gh: no answer' }] } : {}) }));
  process.exit(failed ? 1 : 0);
}
const key = a[0] === 'pr' && a[1] === 'list' ? 'list ' + a[a.indexOf('--head') + 1]
  : a[0] === 'pr' && a[1] === 'view' ? 'view ' + a[2] : null;
if (!key || !(key in data)) { process.stderr.write('fake gh: no answer for ' + a.join(' ')); process.exit(1); }
const ans = data[key];
// Like GitHub, a PR view names its head commit: the head branch's tip here, unless the answer sets one.
if (a[1] === 'view' && ans && ans.headRefName && !('headRefOid' in ans)) {
  try { ans.headRefOid = require('child_process').execFileSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/' + ans.headRefName + '^{commit}'], { encoding: 'utf8' }).trim(); } catch {}
}
process.stdout.write(JSON.stringify(ans));
`;

export function tmp(t, prefix = 'sstack-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A git repo with repo data, a state dir, a fake gh and a rules file, all in one temp folder.
export function setup(t, { data = DATA, init = true, slots = 1, queue = null } = {}) {
  const base = tmp(t);
  const dir = join(base, 'repo');
  const stateDir = join(base, 'state');
  const ghPath = join(base, 'gh.cjs');
  const ghData = join(base, 'gh.json');
  const ghLog = join(base, 'gh.log');
  const rules = join(base, 'AGENTS.md');
  const gitconfig = join(base, 'gitconfig');
  writeFileSync(ghPath, FAKE_GH);
  chmodSync(ghPath, 0o755);
  writeFileSync(ghLog, '');
  writeFileSync(rules, `# rules\n\n- Check slots: ${slots}. At most this many full test runs at once on this machine.\n${queue ? `- Merge queue: \`${queue}\`.\n` : ''}`);
  writeFileSync(gitconfig, '[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');

  const env = { ...process.env };
  for (const k of ['SSTACK_SESSION', 'T3CODE_THREAD_ID', 'SSTACK_SLOT', 'SSTACK_CHECK_SLOTS', 'SSTACK_MERGE_QUEUE', 'SSTACK_TEST_HOLD_TX', 'SSTACK_BIN']) delete env[k];
  Object.assign(env, {
    SSTACK_STATE_DIR: stateDir, SSTACK_GH: ghPath, FAKE_GH: ghData, FAKE_GH_LOG: ghLog,
    SSTACK_RULES: rules, SSTACK_POLL_MS: '100', HOME: base, // never the real ~/.claude/CLAUDE.md
    GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1',
  });

  const git = (args, cwd = dir) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (rel, text, cwd = dir) => {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  };
  const commit = (msg, cwd = dir) => { git(['add', '-A'], cwd); git(['commit', '-q', '-m', msg], cwd); return git(['rev-parse', 'HEAD'], cwd); };

  mkdirSync(dir);
  git(['init', '-q', '-b', 'main']);
  write('.sstack/shared.json', JSON.stringify(data, null, 2));
  write('db/0001_init.sql', 'select 1;\n');
  write('DECISIONS.md', '# Decisions\n\n### D-1 · first\n');
  write('app/clients/[id]/page.tsx', 'export default 1;\n');
  write('pnpm-lock.yaml', 'lock: 1\n');
  write('README.md', 'hello\n');
  commit('initial');

  const run = (args, { cwd = dir, extraEnv = {}, input } = {}) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', input, timeout: 60000 });
    return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
  };
  const start = (args, { cwd = dir, extraEnv = {} } = {}) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.done = new Promise((res) => child.on('close', (code, signal) => res({ code, signal, out, err, all: out + err })));
    child.output = () => out + err;
    return child;
  };
  const worktree = (branch) => {
    const path = join(base, `wt-${branch.replace(/\//g, '-')}`);
    git(['worktree', 'add', '-q', '-b', branch, path]);
    return path;
  };
  // Adds to the fake gh's answers; a key given again replaces its answer.
  const gh = (answers) => {
    let old = {};
    try { old = JSON.parse(readFileSync(ghData, 'utf8')); } catch { /* none yet */ }
    writeFileSync(ghData, JSON.stringify({ ...old, ...answers }));
  };
  // Open PRs and their head branches: prs({ 5: 'feat-a' }).
  const prs = (heads) => gh(Object.fromEntries(Object.entries(heads).map(([n, head]) => [`view ${n}`, { number: Number(n), state: 'OPEN', headRefName: head, files: [] }])));
  const ghCalls = () => readFileSync(ghLog, 'utf8').split('\n').filter(Boolean);
  const db = () => {
    const d = new DatabaseSync(join(stateDir, 'state.db'));
    d.exec('PRAGMA busy_timeout = 5000');
    return d;
  };
  const sql = (q, ...p) => { const d = db(); try { return d.prepare(q).all(...p); } finally { d.close(); } };

  if (init) {
    const r = run(['init']);
    if (r.code !== 0) throw new Error(`init failed: ${r.all}`);
  }
  return { base, dir, stateDir, env, git, write, commit, run, start, worktree, gh, prs, ghCalls, db, sql, rules, exists: existsSync };
}

export const waitFor = async (cond, ms = 15000, step = 50) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
};
