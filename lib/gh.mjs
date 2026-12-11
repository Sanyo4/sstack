// GitHub reads go through the gh CLI. SSTACK_GH overrides the binary (tests use a fake).
// Any failure reads as "unknown", and unknown never releases anything.
import { spawnSync } from 'node:child_process';

function gh(cwd, args) {
  const r = spawnSync(process.env.SSTACK_GH || 'gh', args, { cwd, encoding: 'utf8', timeout: 20000 });
  if (r.error || r.status !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
}

// The PR for a branch: { number, state: OPEN|MERGED|CLOSED } or { state: 'NONE' }, null when unknown.
export function prForBranch(cwd, branch) {
  const list = gh(cwd, ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,state', '--limit', '10']);
  if (!Array.isArray(list)) return null;
  for (const state of ['OPEN', 'MERGED', 'CLOSED']) {
    const pr = list.find((p) => p.state === state);
    if (pr) return pr;
  }
  return { state: 'NONE' };
}

// { number, state, headRefName, headRefOid, files: [{path}] } or null when unknown.
export function prView(cwd, pr) {
  return gh(cwd, ['pr', 'view', String(pr), '--json', 'number,state,headRefName,headRefOid,files,mergedAt']);
}
