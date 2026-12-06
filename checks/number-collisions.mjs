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
      return git(root, ['ls-tree', '--name-only', rev, '--', `${d}/`])
        .split('\n').filter(Boolean).map((f) => path.posix.basename(f));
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

function fetchRev(root, specs) {
  let last = '';
  for (const spec of specs) {
    try {
      git(root, ['fetch', '--quiet', '--depth', '1', 'origin', spec]);
      return git(root, ['rev-parse', 'FETCH_HEAD']).trim();
    } catch (e) { last = e.message; }
  }
  throw new Error(last);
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
  const headRef = me?.head?.ref ?? event?.pull_request?.head?.ref ?? null;

  // The base's own numbers config and numbers, per base ref. The base owns the rules.
  const baseCache = new Map();
  const baseOf = (ref) => {
    if (!baseCache.has(ref)) {
      const sha = fetchRev(opts.root, [`refs/heads/${ref}`, ref]);
      const reader = revReader(opts.root, sha);
      const text = reader.read(CONFIG);
      const kinds = parseConfig(text ?? fs.readFileSync(path.join(opts.root, CONFIG), 'utf8'), `${CONFIG} on ${ref}`);
      baseCache.set(ref, { kinds, ids: new Set(scan(kinds, reader).map(ident)) });
    }
    return baseCache.get(ref);
  };

  const base = baseOf(baseRef);
  const mine = scan(base.kinds, treeReader(opts.root)).filter((e) => !base.ids.has(ident(e)));
  const lines = [];

  for (const pr of prs) {
    if (pr.number === prNumber) continue;
    const theirBase = pr.base?.ref, theirHead = pr.head?.ref;
    if ((headRef && theirBase === headRef) || (theirHead && theirHead === baseRef)) continue; // stacked
    let added;
    try {
      const sha = fetchRev(opts.root, [pr.head?.sha, theirHead && `refs/heads/${theirHead}`, `refs/pull/${pr.number}/head`].filter(Boolean));
      const b = baseOf(theirBase ?? baseRef);
      added = scan(base.kinds, revReader(opts.root, sha)).filter((e) => !b.ids.has(ident(e)));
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
