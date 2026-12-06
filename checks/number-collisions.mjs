#!/usr/bin/env node
// Fails when two files or two lines claim the same number (a migration number, a decision number).
// Reads .sstack/shared.json, key "numbers". Needs only Node 22.13+ and git. gh is used in open-PR mode only.
//
// In-tree mode: no two files of a `dir` kind, and no two lines of a `path` kind, share a number.
// Open-PR mode: a number this PR adds and another open PR adds, under different names, fails.
//
// Exit codes: 0 pass, 1 usage or internal error, 4 a collision was found.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const USAGE =
  'usage: node checks/number-collisions.mjs [--root DIR] [--open-prs [--pr N] [--repo OWNER/NAME] [--base BRANCH]]  ' +
  '(--pr, --repo and --base default to the GitHub Actions env: GITHUB_EVENT_PATH, GITHUB_REPOSITORY; gh binary: $SSTACK_GH)';
const CONFIG = '.sstack/shared.json';

class Fail extends Error {}
const die = (msg) => { throw new Fail(msg); };

function parseArgs(argv) {
  const o = { root: process.cwd(), openPrs: false, pr: null, repo: null, base: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => (i + 1 < argv.length ? argv[++i] : die(`${a} needs a value\n${USAGE}`));
    if (a === '--root') o.root = path.resolve(val());
    else if (a === '--open-prs') o.openPrs = true;
    else if (a === '--pr') o.pr = Number(val());
    else if (a === '--repo') o.repo = val();
    else if (a === '--base') o.base = val();
    else die(`unknown argument ${a}\n${USAGE}`);
  }
  if (o.pr !== null && !Number.isInteger(o.pr)) die(`--pr must be a number\n${USAGE}`);
  return o;
}

function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    throw new Error(`git ${args.join(' ')} failed: ${String(e.stderr || e.message).trim()}`);
  }
}

// A reader gives the files of one tree: the working tree, or a commit.
const treeReader = (root) => ({
  list(dir) {
    try { return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name); }
    catch { return []; }
  },
  read(p) {
    try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return null; }
  },
});
const revReader = (root, rev) => ({
  list(dir) {
    try {
      const d = dir.replace(/\/+$/, '');
      // -z: git quotes non-ASCII names otherwise. Files only (blobs, not subtrees, symlinks or submodules), as treeReader.
      return git(root, ['ls-tree', '-z', rev, '--', `${d}/`])
        .split('\0').filter(Boolean)
        .map((rec) => /^(\d+) (\w+) \w+\t([\s\S]*)$/.exec(rec))
        .filter((m) => m && m[2] === 'blob' && (m[1] === '100644' || m[1] === '100755'))
        .map((m) => path.posix.basename(m[3]));
    } catch { return []; }
  },
  read(p) {
    try { return git(root, ['show', `${rev}:${p}`]); } catch { return null; }
  },
});

function parseConfig(text, where) {
  let json;
  try { json = JSON.parse(text); } catch (e) { die(`${where} is not valid JSON: ${e.message}`); }
  const numbers = json.numbers ?? {};
  const kinds = {};
  for (const [name, k] of Object.entries(numbers)) {
    try {
      if (k.dir && k.file) kinds[name] = { shape: 'dir', dir: k.dir, re: new RegExp(k.file) };
      else if (k.path && k.line) kinds[name] = { shape: 'path', path: k.path, re: new RegExp(k.line) };
      else die(`${where}: number kind "${name}" needs dir + file, or path + line`);
    } catch (e) {
      if (e instanceof Fail) throw e;
      die(`${where}: number kind "${name}" has a bad regex: ${e.message}`);
    }
  }
  return kinds;
}

// The captured text is the key. Leading zeros are dropped (0004 and 4 are one number), a letter suffix is kept (452a is not 452).
const keyOf = (s) => s.replace(/^0+(?=\d)/, '');

// Entry: { kind, key, name, label }. Same kind + key + name is one claim seen twice.
function scan(kinds, reader) {
  const out = [];
  for (const [kind, k] of Object.entries(kinds)) {
    if (k.shape === 'dir') {
      for (const f of reader.list(k.dir).sort()) {
        const m = k.re.exec(f);
        if (m && m[1] !== undefined) out.push({ kind, key: keyOf(m[1]), name: f, label: `${k.dir}/${f}` });
      }
    } else {
      const text = reader.read(k.path);
      if (text === null) continue;
      text.split('\n').forEach((line, i) => {
        const m = k.re.exec(line.replace(/\r$/, ''));
        if (m && m[1] !== undefined) out.push({ kind, key: keyOf(m[1]), name: line.trim(), label: `${k.path}:${i + 1} (${line.trim()})` });
      });
    }
  }
  return out;
}

const ident = (e) => `${e.kind}\0${e.key}\0${e.name}`;
const keyId = (e) => `${e.kind}\0${e.key}`;
// A PR adds a number when the base has no entry of that kind and key at all. A renamed or reworded entry on the base is not an add.
const addedOver = (entries, baseKeys) => entries.filter((e) => !baseKeys.has(keyId(e)));

function inTree(kinds, reader) {
  const groups = new Map();
  for (const e of scan(kinds, reader)) {
    const g = `${e.kind}\0${e.key}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(e);
  }
  const lines = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    lines.push(`${list[0].kind} number ${list[0].key} is used twice: ${list.map((e) => e.label).join(' and ')}. Renumber the newer one.`);
  }
  return lines;
}

// Every open PR, 100 per page, until a short page.
function ghJson(repo) {
  const gh = process.env.SSTACK_GH || 'gh';
  const all = [];
  for (let page = 1; ; page++) {
    let out;
    try {
      out = execFileSync(gh, ['api', `repos/${repo}/pulls?state=open&per_page=100&page=${page}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
    } catch (e) {
      throw new Error(`${gh} api failed: ${String(e.stderr || e.message).trim()}`);
    }
    const list = JSON.parse(out);
    if (!Array.isArray(list)) die('the open-PR list was not an array');
    all.push(...list);
    if (list.length < 100) return all;
  }
}

// A full clone fetches without --depth: --depth 1 would cut the fetched commit off its parents, and the merge base of HEAD
// and the base could not be found. A shallow clone (CI) fetches at depth 1.
function fetchRev(root, specs) {
  const depth = git(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true' ? ['--depth', '1'] : [];
  let last = '';
  for (const spec of specs) {
    try {
      git(root, ['fetch', '--quiet', ...depth, 'origin', spec]);
      return git(root, ['rev-parse', 'FETCH_HEAD']).trim();
    } catch (e) { last = e.message; }
  }
  throw new Error(last);
}

// Head and base are in one repo. head.repo (or base.repo) null is a deleted fork: not this repo. Only a missing `repo` key
// (the API left it out) counts as the same repo.
function sameRepo(pr) {
  if (pr?.head?.repo === null || pr?.base?.repo === null) return false;
  const h = pr?.head?.repo?.full_name, b = pr?.base?.repo?.full_name;
  return typeof h !== 'string' || typeof b !== 'string' || h.toLowerCase() === b.toLowerCase();
}

// The base this checkout was cut from, before it moved. GitHub's merge ref (CI) is a merge commit whose second parent is
// the PR head and whose first parent is that base, read with cat-file so a shallow clone is fine; fetch it when missing.
// Any other HEAD, including a merge of main into the PR branch, uses the merge base of HEAD and the base fetched now.
// null when it cannot be found (shallow history).
function priorBase(root, baseSha, headSha) {
  try {
    const parents = git(root, ['cat-file', '-p', 'HEAD']).split('\n\n')[0].split('\n').filter((l) => l.startsWith('parent ')).map((l) => l.slice(7).trim());
    if (parents.length === 2 && headSha && parents[1] === headSha) {
      try { git(root, ['cat-file', '-e', `${parents[0]}^{commit}`]); } catch { fetchRev(root, [parents[0]]); }
      return parents[0];
    }
    return git(root, ['merge-base', 'HEAD', baseSha]).trim() || null;
  } catch { return null; }
}

// Numbers of the open PRs in the same stack as this one: every PR above it (its base chain leads to this head) and
// every PR below it (this base chain leads to its head). Only branches of the base repo can be a link in the chain.
function stackOf(prs, me) {
  const stacked = new Set();
  const grow = (start, link) => {
    const refs = new Set(start);
    for (let grew = true; grew;) {
      grew = false;
      for (const p of prs) {
        if (p.number === me.number || stacked.has(p.number)) continue;
        const next = link(p, refs);
        if (next === null) continue;
        stacked.add(p.number);
        if (next) refs.add(next);
        grew = true;
      }
    }
  };
  // Above: p targets a branch that is this head, or the head of a PR above. p's own head may sit in a fork.
  if (me.headRef && me.same) grow([me.headRef], (p, refs) => (refs.has(p.base?.ref) ? (sameRepo(p) ? p.head?.ref : '') : null));
  // Below: p's head is a branch of the base repo that this base, or the base of a PR below, points at.
  if (me.baseRef) grow([me.baseRef], (p, refs) => (sameRepo(p) && refs.has(p.head?.ref) ? (p.base?.ref ?? '') : null));
  return stacked;
}

function openPrs(opts) {
  let event = null;
  if (process.env.GITHUB_EVENT_PATH) {
    try { event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')); } catch { /* not an event file */ }
  }
  const repo = opts.repo ?? process.env.GITHUB_REPOSITORY;
  const prNumber = opts.pr ?? event?.pull_request?.number ?? null;
  if (!repo) die(`open-PR mode needs --repo or GITHUB_REPOSITORY\n${USAGE}`);
  if (prNumber === null) die(`open-PR mode needs --pr or a pull_request event in GITHUB_EVENT_PATH\n${USAGE}`);

  const prs = ghJson(repo);
  const me = prs.find((p) => p.number === prNumber);
  const baseRef = opts.base ?? me?.base?.ref ?? event?.pull_request?.base?.ref ?? 'main';
  const mine0 = me ?? event?.pull_request ?? null;
  const headRef = mine0?.head?.ref ?? null;

  // The base's own numbers config and numbers, per base ref. The base owns the rules.
  const baseCache = new Map();
  const baseOf = (ref) => {
    if (!baseCache.has(ref)) {
      const sha = fetchRev(opts.root, [`refs/heads/${ref}`, ref]);
      const reader = revReader(opts.root, sha);
      const text = reader.read(CONFIG);
      const kinds = parseConfig(text ?? fs.readFileSync(path.join(opts.root, CONFIG), 'utf8'), `${CONFIG} on ${ref}`);
      const keys = new Map();
      for (const e of scan(kinds, reader)) keys.set(keyId(e), [...(keys.get(keyId(e)) ?? []), e]);
      baseCache.set(ref, { kinds, sha, keys });
    }
    return baseCache.get(ref);
  };

  const base = baseOf(baseRef);
  const tree = scan(base.kinds, treeReader(opts.root));
  const lines = [];

  // What this PR adds is what the tree has that the base it was cut from did not have. A reworded heading adds nothing.
  const prior = priorBase(opts.root, base.sha, event?.pull_request?.head?.sha ?? me?.head?.sha ?? null);
  let mine;
  if (prior === null) {
    process.stderr.write('warning: the base this checkout was cut from is not in its history (shallow clone?), so the moved-base check is skipped\n');
    mine = addedOver(tree, base.keys);
  } else {
    const priorKeys = new Set(scan(base.kinds, revReader(opts.root, prior)).map(keyId));
    mine = addedOver(tree, priorKeys);
    // The base may have moved since: a number this PR adds, which the base now has under another name, is a clash with
    // something that merged meanwhile.
    const here = new Set(tree.map(ident));
    for (const e of mine) {
      const theirs = base.keys.get(keyId(e));
      if (!theirs || theirs.some((b) => b.name === e.name) || theirs.some((b) => here.has(ident(b)))) continue;
      lines.push(`${e.kind} number ${e.key}: this PR has ${e.label} and ${baseRef} has ${theirs[0].label}. ${baseRef} moved since this checkout: sync this branch with ${baseRef}, or re-run CI on a fresh merge.`);
    }
  }

  const stacked = stackOf(prs, { number: prNumber, headRef, baseRef, same: sameRepo(mine0) });

  for (const pr of prs) {
    if (pr.number === prNumber) continue;
    const theirBase = pr.base?.ref, theirHead = pr.head?.ref;
    if (stacked.has(pr.number)) continue;
    let added;
    try {
      // The branch of that name is theirs only when the PR is from this repo. A fork's branch of the same name is another thing.
      const sha = fetchRev(opts.root, [pr.head?.sha, `refs/pull/${pr.number}/head`, sameRepo(pr) && theirHead && `refs/heads/${theirHead}`].filter(Boolean));
      added = addedOver(scan(base.kinds, revReader(opts.root, sha)), baseOf(theirBase ?? baseRef).keys);
    } catch (e) {
      process.stderr.write(`warning: PR #${pr.number} skipped, its head could not be fetched: ${e.message}\n`);
      continue;
    }
    for (const a of mine) {
      for (const t of added) {
        if (a.kind === t.kind && a.key === t.key && a.name !== t.name) {
          lines.push(`${a.kind} number ${a.key}: this PR adds ${a.label} and PR #${pr.number} adds ${t.label}. The holder in the hub's ledger keeps the number; the other renumbers.`);
        }
      }
    }
  }
  return lines;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfgPath = path.join(opts.root, CONFIG);
  if (!fs.existsSync(cfgPath)) die(`${CONFIG} not found under ${opts.root}`);
  const kinds = parseConfig(fs.readFileSync(cfgPath, 'utf8'), CONFIG);
  const lines = opts.openPrs ? openPrs(opts) : inTree(kinds, treeReader(opts.root));
  if (lines.length) {
    for (const l of lines) console.error(`number-collisions: ${l}`);
    return 4;
  }
  console.log(`number-collisions: ok (${opts.openPrs ? 'open PRs' : 'in tree'}, ${Object.keys(kinds).length} kinds)`);
  return 0;
}

try {
  process.exitCode = main();
} catch (e) {
  console.error(`number-collisions: ${e.message}`);
  process.exitCode = 1;
}
