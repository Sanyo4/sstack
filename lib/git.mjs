// Git reads. Nothing here writes to a repo.
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { Exit, globToRegex } from './util.mjs';

export function git(cwd, args, { allowFail = false, timeout = 30000, input, encoding = 'utf8', maxBuffer = 64 * 1024 * 1024 } = {}) {
  const r = spawnSync('git', args, {
    cwd, encoding, timeout, maxBuffer, input: input && Buffer.from(input),
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  // An error with status 0 is output cut short at maxBuffer.
  if (r.error || r.status !== 0) {
    if (allowFail) return null;
    throw new Exit(1, `git ${args.join(' ')} failed: ${(r.error?.message || String(r.stderr || '')).trim()}`);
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

const BATCH = { timeout: 120000 }; // one process does the work of many, on a machine that may be busy
const MIB = 1024 * 1024;

// What git has under each object name, in order: a match of oid, type and size, or null when git finds
// no object it can open there. One process for all the names.
function resolveObjects(cwd, names) {
  const out = lines(git(cwd, ['cat-file', '--batch-check', '--buffer'], { ...BATCH, input: names.map((n) => `${n}\n`).join('') }));
  if (out.length !== names.length) throw new Exit(1, `git cat-file answered ${out.length} of ${names.length} names, so the numbers in use are not known.`);
  return out.map((l) => /^([0-9a-f]+) (\w+) (\d+)$/.exec(l));
}

// Yields [object, its content] for each { oid, type, size }. One process per 32 MiB of content, so
// memory stays bounded; a larger object gets a process of its own.
function* readObjects(cwd, objects) {
  for (let i = 0; i < objects.length;) {
    const part = [];
    let bytes = MIB; // room for the header lines, and for what git says on stderr
    do {
      part.push(objects[i]);
      bytes += objects[i++].size + 100;
    } while (i < objects.length && bytes + objects[i].size < 32 * MIB);
    const out = git(cwd, ['cat-file', '--batch', '--buffer'], { ...BATCH, encoding: 'buffer', maxBuffer: bytes, input: part.map((o) => `${o.oid}\n`).join('') });
    let at = 0;
    for (const o of part) {
      const head = `${o.oid} ${o.type} ${o.size}\n`;
      const start = at + head.length;
      at = start + o.size + 1;
      if (out.toString('latin1', start - head.length, start) !== head || out.length < at) throw new Exit(1, `git cat-file could not read ${o.oid}, so the numbers in use are not known.`);
      yield [o, out.subarray(start, at - 1)];
    }
  }
}

// A file name from its bytes. Bytes that are not UTF-8 are written as octal, as git writes them, so two
// names that differ only there do not read as one.
const nameOf = (bytes) => (isUtf8(bytes) ? bytes.toString()
  : bytes.toString('latin1').replace(/[\x80-\xff]/g, (c) => `\\${c.charCodeAt(0).toString(8)}`));

// The entries of a raw tree object, a run of `<mode> <name>\0<oid in bytes>`.
function treeEntries({ oid }, tree) {
  const entries = [];
  for (let at = 0; at < tree.length;) {
    const [space, end] = [tree.indexOf(' ', at), tree.indexOf(0, at)];
    const next = end + 1 + oid.length / 2;
    if (space < at || space > end || next > tree.length) throw new Exit(1, `git tree ${oid} is damaged, so the numbers in use are not known.`);
    entries.push({ mode: tree.toString('latin1', at, space), name: nameOf(tree.subarray(space + 1, end)), oid: tree.toString('hex', end + 1, next) });
    at = next;
  }
  return entries;
}

// A kind's dir or path as git spells it from the repo's top folder; '' is the top folder itself. An
// accent has two spellings in Unicode, and macOS writes both, so names are compared in one of them.
function repoPath(p) {
  const path = posix.normalize(p);
  if (!p || /^(\/|:|\.\.(\/|$))/.test(path)) throw new Exit(1, `The number path "${p}" must be a path from the repo's top folder, such as docs/DECISIONS.md.`);
  return path.replace(/^\.?\/*$|\/+$/, '').normalize('NFC');
}

// What is at `path` on each ref: one { oid, type, size, refs } per distinct object, in the order `refs`
// first lead to it. It goes down one folder at a time, because git gives the same answer for a path that
// is not there and for an object it cannot open. Here a path no folder lists is left out, and an object
// that a commit or a folder names and git cannot open is an error. A ref that does not lead to a commit
// or folder git can open is left out.
function objectsAt(cwd, refs, path) {
  let found = refs.map((ref) => ({ name: `${ref}^{tree}`, refs: [ref] }));
  const open = () => {
    const objects = resolveObjects(cwd, found.map((f) => f.name));
    const shared = new Map();
    objects.forEach((m, i) => {
      if (!m) return;
      if (!shared.has(m[1])) shared.set(m[1], { oid: m[1], type: m[2], size: Number(m[3]), refs: [] });
      for (const ref of found[i].refs) shared.get(m[1]).refs.push(ref);
    });
    return [[...shared.values()], found.filter((f, i) => !objects[i])];
  };
  const unreadable = (what, { refs: [ref], name }) => {
    const names = lines(git(cwd, ['for-each-ref', '--format=%(objectname) %(refname:short)'], { allowFail: true }))
      .filter((l) => l.startsWith(`${ref} `)).map((l) => l.slice(ref.length + 1)).join(', ');
    return new Exit(1, `git cannot open ${what} on ${names || ref} (${name}), so the numbers in use are not known. Run \`git fetch --refetch origin\`. If that does not help, \`git fsck\` names the damaged object.`);
  };
  let [at, closed] = open();
  if (closed.length) {
    const i = resolveObjects(cwd, closed.map((f) => `${f.refs[0]}^{commit}`)).findIndex(Boolean);
    if (i >= 0) throw unreadable('the top folder', closed[i]);
  }
  for (const part of path.split('/').filter(Boolean)) {
    const next = new Map(); // oid -> { name, refs }
    for (const [o, content] of readObjects(cwd, at.filter((x) => x.type === 'tree'))) {
      for (const e of treeEntries(o, content)) {
        if (e.mode === '160000' || e.name.normalize('NFC') !== part) continue; // a submodule's files are another repo's
        if (!next.has(e.oid)) next.set(e.oid, { name: e.oid, refs: [] });
        for (const ref of o.refs) next.get(e.oid).refs.push(ref);
      }
    }
    found = [...next.values()];
    if (!found.length) return [];
    [at, closed] = open();
    if (closed.length) throw unreadable(path, closed[0]);
  }
  return at;
}

// Numbers of one kind at each of `refs`. Yields [refs that share the content, Map n -> [labels]], one
// time per distinct dir or file, in the order `refs` first lead to it. One label per file or line that
// carries a number, so a number written twice is counted twice, whatever its labels say. A label is a
// file name or a line. More refs start no more git processes; only more distinct content does.
// A ref that leads to no such dir or file is not yielded. A read that fails or stops short throws, or
// a number in use is given out again.
function* scanNumbers(cwd, refs, kind) {
  const where = kind.dir ?? kind.path;
  if (!refs.length || where === undefined) return;
  const objects = objectsAt(cwd, refs, repoPath(where))
    .filter((o) => o.type === 'tree' || (!kind.dir && o.type === 'blob'));
  const re = new RegExp(kind.dir ? kind.file : kind.line);
  for (const [o, content] of readObjects(cwd, objects)) {
    const found = new Map();
    // A `path` that is a folder at some ref reads as its names, like a dir.
    for (const text of o.type === 'tree' ? treeEntries(o, content).map((e) => e.name) : content.toString().split('\n')) {
      const m = text.match(re);
      if (!m) continue;
      const n = Number.parseInt(m[1], 10);
      found.set(n, [...(found.get(n) || []), kind.dir ? text : text.trim()]);
    }
    yield [o.refs, found];
  }
}

// Map ref -> its numbers (Map n -> [labels], empty when it has none).
export function numbersAtEach(cwd, refs, kind) {
  const out = new Map(refs.map((r) => [r, new Map()]));
  for (const [same, found] of scanNumbers(cwd, [...out.keys()], kind)) {
    for (const r of same) for (const [n, labels] of found) out.get(r).set(n, [...(out.get(r).get(n) || []), ...labels]);
  }
  return out;
}

export const numbersAt = (cwd, ref, kind) => numbersAtEach(cwd, [ref], kind).get(ref);

// What merging `tip` into `defRef` would give, without touching the repo: the merged tree and the
// conflicted paths, as placePath gives them. Null when git cannot tell (exit other than 0 clean or 1
// conflicted). The plain conflict style keeps lines both sides share out of the hunk, whatever the
// user's git config says. `top` is the repo's top folder: git names the paths from where it runs.
export function mergePreview(top, defRef, tip) {
  const r = spawnSync('git', ['-c', 'merge.conflictStyle=merge', 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', defRef, tip], {
    cwd: top, encoding: 'latin1', timeout: 30000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.status !== 0 && r.status !== 1) return null;
  const [tree, ...conflicts] = r.stdout.split('\0').filter(Boolean);
  return tree ? { tree, conflicts: new Set(conflicts.map((c) => c.split('/').map((part) => nameOf(Buffer.from(part, 'latin1'))).join('/').normalize('NFC'))) } : null;
}

// The repo path of one place a number occurs (a file for dir kinds, the file for line kinds).
export const placePath = (kind, label) => (kind.dir ? posix.join(repoPath(kind.dir), label.normalize('NFC')) : repoPath(kind.path));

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

// The numbers `after` has beyond `before` (both from numbersAt): a number is added when it occurs more
// often after than before. A new label for an old number adds nothing. Map n -> its labels beyond those before.
export function numbersAdded(before, after) {
  const out = new Map();
  for (const [n, labels] of after) {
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
  if (!base) return false;
  const at = numbersAtEach(cwd, [shared, base], kind);
  return count(at.get(shared), n) > count(at.get(base), n);
}

// The highest number of a kind on any ref, and its label on the first ref that has it. Null when no
// ref has one. A ref whose object is not there is skipped; when that is all of them, it is an error.
export function highestOnAnyRef(cwd, kind) {
  const tips = [...new Set(lines(git(cwd, ['for-each-ref', '--format=%(objectname)', 'refs/heads', 'refs/remotes', 'refs/tags'])))];
  let top = null;
  for (const [, found] of scanNumbers(cwd, tips, kind)) {
    for (const [n, labels] of found) if (!top || n > top.n) top = { n, label: labels[0] };
  }
  if (!top && tips.length && !resolveObjects(cwd, tips).some(Boolean)) throw new Exit(1, 'git can read no ref in this repo, so the highest number in use is not known.');
  return top;
}
