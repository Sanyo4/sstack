// Git reads. Nothing here writes to a repo.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { Exit, globToRegex } from './util.mjs';

export function git(cwd, args, { allowFail = false, timeout = 30000 } = {}) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.status !== 0) {
    if (allowFail) return null;
    throw new Exit(1, `git ${args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  }
  return r.stdout;
}

const lines = (s) => (s || '').split('\n').filter(Boolean);

export function githubKey(url) {
  const m = url && url.match(/github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? `github.com/${m[1]}/${m[2]}` : null;
}

export function repoInfo(cwd) {
  const top = git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true })?.trim();
  if (!top) throw new Exit(2, `${cwd} is not inside a git repo.`);
  const commonDir = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const url = git(cwd, ['remote', 'get-url', 'origin'], { allowFail: true })?.trim() || null;
  const branch = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true })?.trim() || null;
  return { cwd, top, commonDir, url, hasOrigin: !!url, key: githubKey(url) || url || commonDir, branch };
}

export const refExists = (cwd, ref) => git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true }) !== null;
export const revParse = (cwd, ref) => git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true })?.trim() || null;

export function findDefaultBranch(cwd, current) {
  const head = git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFail: true })?.trim();
  if (head) return head.replace(/^origin\//, '');
  for (const b of ['main', 'master']) if (refExists(cwd, `refs/heads/${b}`) || refExists(cwd, `refs/remotes/origin/${b}`)) return b;
  return current || 'main';
}

// The ref to compare against: origin/<default> when it exists, else the local branch.
export function defaultRef(cwd, name) {
  return refExists(cwd, `refs/remotes/origin/${name}`) ? `origin/${name}` : name;
}

export const isAncestor = (cwd, a, b) => git(cwd, ['merge-base', '--is-ancestor', a, b], { allowFail: true }) !== null;
// The branch a local branch was made from, from the first line git wrote in its reflog
// ("branch: Created from <name>"); a rename keeps that line. Null when there is no such line.
export function createdFrom(cwd, branch) {
  const first = lines(git(cwd, ['reflog', 'show', '--format=%gs', `refs/heads/${branch}`, '--'], { allowFail: true })).at(-1);
  const m = first && /^branch: Created from (.+)$/.exec(first);
  return m ? m[1].replace(/^refs\/heads\//, '') : null;
}
export const mergeBase = (cwd, a, b) => git(cwd, ['merge-base', a, b], { allowFail: true })?.trim() || null;

export function diffFiles(cwd, base, tip) {
  return lines(git(cwd, ['diff', '--name-only', '--no-renames', base, tip], { allowFail: true }));
}

// A branch's tip: the local branch, else origin's. Null when neither is here.
export const branchTip = (cwd, branch) => revParse(cwd, `refs/heads/${branch}`) || revParse(cwd, `refs/remotes/origin/${branch}`);

// Files a branch changes since it left the default branch. [] when the branch is not here.
export function branchFiles(cwd, defRef, branch) {
  const tip = branchTip(cwd, branch);
  if (!tip) return [];
  const base = mergeBase(cwd, defRef, tip);
  return base ? diffFiles(cwd, base, tip) : [];
}

// A branch's commit on origin right now (ls-remote), or null when unknown.
export function remoteTip(info, branch) {
  const out = git(info.cwd, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { allowFail: true, timeout: 15000 });
  return out?.trim().split(/\s+/)[0] || null;
}

// Gone means: not a local branch, and not on origin. Unknown (ls-remote failed) is not gone.
export function branchGone(info, branch) {
  if (refExists(info.cwd, `refs/heads/${branch}`)) return false;
  if (!info.hasOrigin) return true;
  const out = git(info.cwd, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { allowFail: true, timeout: 15000 });
  return out !== null && out.trim() === '';
}

// Repo data: .sstack/shared.json on the default branch, else in the working tree.
export function readRepoData(info, defRef) {
  let text = git(info.cwd, ['show', `${defRef}:.sstack/shared.json`], { allowFail: true });
  let where = `${defRef}:.sstack/shared.json`;
  const file = join(info.top, '.sstack', 'shared.json');
  if (text === null && existsSync(file)) { text = readFileSync(file, 'utf8'); where = file; }
  if (text === null) return { version: 1, numbers: {}, areas: {}, missing: true };
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Exit(1, `${where} does not parse: ${e.message}`); }
  data.numbers ||= {};
  data.areas ||= {};
  data.where = where;
  return data;
}

export function validateRepoData(data) {
  const problems = [];
  for (const [kind, k] of Object.entries(data.numbers)) {
    const dirShape = typeof k.dir === 'string' && typeof k.file === 'string';
    const pathShape = typeof k.path === 'string' && typeof k.line === 'string';
    if (dirShape === pathShape) problems.push(`number kind ${kind} needs dir+file or path+line`);
    for (const re of [k.file, k.line]) if (re) try { new RegExp(re); } catch { problems.push(`number kind ${kind}: bad regex ${re}`); }
  }
  for (const [name, a] of Object.entries(data.areas)) {
    if (!['one', 'many'].includes(a.mode)) problems.push(`area ${name}: mode must be one or many`);
    if (!Array.isArray(a.paths) || !a.paths.length) problems.push(`area ${name}: paths must be a non-empty list`);
  }
  return problems;
}

export function areaMatchers(data) {
  return Object.entries(data.areas).map(([name, a]) => ({ name, ...a, res: (a.paths || []).map(globToRegex) }));
}

export const areasForFile = (matchers, file) => matchers.filter((a) => a.res.some((r) => r.test(file)));

// Numbers of one kind at a commit: Map n -> [labels], one label per file or line that carries it,
// so a number written twice is counted twice, whatever its labels say. A label is a file name or a line.
export function numbersAt(cwd, ref, kind) {
  const found = new Map();
  const add = (n, label) => found.set(n, [...(found.get(n) || []), label]);
  if (kind.dir) {
    const re = new RegExp(kind.file);
    const dir = kind.dir.replace(/\/+$/, '');
    for (const path of lines(git(cwd, ['ls-tree', '--name-only', ref, '--', `${dir}/`], { allowFail: true }))) {
      const m = basename(path).match(re);
      if (m) add(Number.parseInt(m[1], 10), basename(path));
    }
  } else if (kind.path) {
    const re = new RegExp(kind.line);
    for (const line of (git(cwd, ['show', `${ref}:${kind.path}`], { allowFail: true }) || '').split('\n')) {
      const m = line.match(re);
      if (m) add(Number.parseInt(m[1], 10), line.trim());
    }
  }
  return found;
}

// What merging `tip` into `defRef` would give, without touching the repo: the merged tree and the
// conflicted paths. Null when git cannot tell (exit other than 0 clean or 1 conflicted). The plain
// conflict style keeps lines both sides share out of the hunk, whatever the user's git config says.
export function mergePreview(cwd, defRef, tip) {
  const r = spawnSync('git', ['-c', 'merge.conflictStyle=merge', 'merge-tree', '--write-tree', '--name-only', '--no-messages', defRef, tip], {
    cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.status !== 0 && r.status !== 1) return null;
  const [tree, ...conflicts] = lines(r.stdout);
  return tree ? { tree, conflicts: new Set(conflicts) } : null;
}

// The repo path of one place a number occurs (a file for dir kinds, the file for line kinds).
export const placePath = (kind, label) => (kind.dir ? `${kind.dir.replace(/\/+$/, '')}/${label}` : kind.path);

// The labels in `a` beyond those in `b`, each label in `b` taken out once.
export function minus(a = [], b = []) {
  const left = [...b];
  return a.filter((l) => {
    const i = left.indexOf(l);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
}

const count = (found, n) => found.get(n)?.length ?? 0;

// The numbers a commit adds since base: a number is added when it occurs more often at tip than at
// base. A new label for an old number adds nothing. Map n -> the labels at tip beyond those at base.
export function numbersAdded(cwd, base, tip, kind) {
  const before = numbersAt(cwd, base, kind);
  const out = new Map();
  for (const [n, labels] of numbersAt(cwd, tip, kind)) {
    if (labels.length > count(before, n)) out.set(n, minus(labels, before.get(n)));
  }
  return out;
}

// Does commit `tip` carry branch `from`'s add of number n? Yes when the history the two share
// already has n more often than where `tip` left the default branch: the commit that adds it
// (from's tip or an older one) is an ancestor of `tip`.
export function carries(cwd, defRef, kind, n, tip, from) {
  const fromTip = from && branchTip(cwd, from);
  const shared = fromTip && tip && mergeBase(cwd, fromTip, tip);
  const base = shared && mergeBase(cwd, defRef, tip);
  return !!base && count(numbersAt(cwd, shared, kind), n) > count(numbersAt(cwd, base, kind), n);
}

// The highest number of a kind on any ref.
export function highestOnAnyRef(cwd, kind) {
  const shas = new Set(lines(git(cwd, ['for-each-ref', '--format=%(objectname)', 'refs/heads', 'refs/remotes', 'refs/tags'], { allowFail: true })));
  let max = null;
  let label = null;
  for (const sha of shas) {
    for (const [n, ls] of numbersAt(cwd, sha, kind)) if (max === null || n > max) { max = n; label = ls[0]; }
  }
  return max === null ? null : { n: max, label };
}
