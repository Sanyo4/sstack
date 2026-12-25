// GitHub reads go through the gh CLI. SSTACK_GH overrides the binary (tests use a fake).
// Any failure reads as "unknown", and unknown never releases anything.
import { spawnSync } from 'node:child_process';

// `partial`: gh exits 1 when GitHub answers only part of a GraphQL request, and still prints that part.
function gh(cwd, args, { partial = false, parse = JSON.parse } = {}) {
  const r = spawnSync(process.env.SSTACK_GH || 'gh', args, { cwd, encoding: 'utf8', timeout: 20000 });
  if (r.error || (r.status !== 0 && !partial)) return null;
  try { return parse(r.stdout); } catch { return null; }
}

// Of a branch name's PRs, the open one first, then merged, then closed. A fork's PR with the same
// branch name is one of them: GitHub filters by the name alone.
function pickPr(list) {
  for (const state of ['OPEN', 'MERGED', 'CLOSED']) {
    const pr = list.find((p) => p.state === state);
    if (pr) return pr;
  }
  return { state: 'NONE' };
}

// The PR for a branch: { number, state: OPEN|MERGED|CLOSED } or { state: 'NONE' }, null when unknown.
export function prForBranch(cwd, branch) {
  const list = gh(cwd, ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,state', '--limit', '10']);
  return Array.isArray(list) ? pickPr(list) : null;
}

// The repo `gh pr list` asks from here: { host, owner, name }, null when unknown. gh itself says so,
// because its choice takes in every remote, `gh repo set-default`, GH_HOST, GH_REPO and the ssh config.
// A host with a port is unknown too: `gh api --hostname` takes none.
export function baseRepo(cwd) {
  return gh(cwd, ['browse', '--no-browser'], { parse: (out) => {
    const { host, pathname } = new URL(out.trim());
    const [, owner, name] = /^\/([^/]+)\/([^/]+)$/.exec(pathname);
    return host.includes(':') ? null : { host, owner, name };
  } });
}

// The same answer for many branches of the repo baseRepo gave: Map branch -> what prForBranch gives.
// It sends the query `gh pr list` sends, once per branch under its own alias, 50 branches to a request.
// GitHub answers each alias or leaves it null, so a branch without a whole answer is unknown (null)
// and the others stand. Names go in as raw variables (-f): gh reads no {placeholder}, @file or number
// in them.
export function prsForBranches(cwd, repo, branches) {
  const found = new Map();
  for (let i = 0; i < branches.length; i += 50) {
    const some = branches.slice(i, i + 50);
    const query = `query($owner:String!,$repo:String!,${some.map((_, n) => `$b${n}:String!`).join(',')}){${some.map((_, n) =>
      `b${n}:repository(owner:$owner,name:$repo){pullRequests(headRefName:$b${n},states:[OPEN,CLOSED,MERGED],first:10,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number state}}}`).join(' ')}}`;
    const answer = gh(cwd, ['api', 'graphql', '--hostname', repo.host, '-f', `owner=${repo.owner}`, '-f', `repo=${repo.name}`,
      ...some.flatMap((b, n) => ['-f', `b${n}=${b}`]), '-f', `query=${query}`], { partial: true });
    some.forEach((b, n) => {
      const list = answer?.data?.[`b${n}`]?.pullRequests?.nodes;
      found.set(b, Array.isArray(list) && list.every((p) => p?.number && p.state) ? pickPr(list) : null);
    });
  }
  return found;
}

// { number, state, headRefName, headRefOid, files: [{path}] } or null when unknown.
export function prView(cwd, pr) {
  return gh(cwd, ['pr', 'view', String(pr), '--json', 'number,state,headRefName,headRefOid,files,mergedAt']);
}
