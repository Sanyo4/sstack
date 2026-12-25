// What every command needs: the state file, the repo, repo data, and who is calling.
// Also the shared write paths: facts about a holder, ending a branch, taking areas.
import { relative, resolve } from 'node:path';
import { openDb, one, all, run, tx } from './db.mjs';
import { repoInfo, defaultRef, readRepoData, areaMatchers, areasForFile, branchGone, branchFiles, branchTip, isAncestor, revParse, mergeBase, createdFrom } from './git.mjs';
import { prForBranch, baseRepo, prsForBranches } from './gh.mjs';
import { Exit, now, ago, shortTime } from './util.mjs';

export function context(opts, { needRepo = true, caller = true } = {}) {
  const db = openDb();
  const cwd = resolve(opts.C || process.cwd());
  const info = repoInfo(cwd);
  const repo = one(db, 'SELECT * FROM repos WHERE key = ?', info.key);
  if (!repo && needRepo) throw new Exit(2, `This repo (${info.key}) is not set up. Run \`sstack init\` here.`);
  const ctx = { db, opts, cwd, info, repo, out: [] };
  if (repo) {
    ctx.defRef = defaultRef(cwd, repo.default_branch);
    ctx.data = readRepoData(info, ctx.defRef);
    ctx.areas = areaMatchers(ctx.data);
    ctx.caller = caller ? resolveCaller(ctx, { useFlag: !opts.reason }) : null;
    if (ctx.caller) tx(db, () => run(db, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', now(), ctx.caller.id));
  }
  return ctx;
}

export const sessionByName = (ctx, name) =>
  one(ctx.db, 'SELECT * FROM sessions WHERE repo_id = ? AND name = ?', ctx.repo.id, name);
export const sessionById = (ctx, id) => (id ? one(ctx.db, 'SELECT * FROM sessions WHERE id = ?', id) : null);
export const branchByName = (ctx, name) =>
  one(ctx.db, 'SELECT * FROM branches WHERE repo_id = ? AND branch = ?', ctx.repo.id, name);
export const branchById = (ctx, id) => (id ? one(ctx.db, 'SELECT * FROM branches WHERE id = ?', id) : null);
export const openBranches = (ctx) =>
  all(ctx.db, "SELECT * FROM branches WHERE repo_id = ? AND state = 'open' ORDER BY id", ctx.repo.id);

// Who is calling, first match wins: --session (or --as), SSTACK_SESSION,
// the session whose thread is T3CODE_THREAD_ID, the session that owns this branch.
// In `release --session X --reason R`, --session names the target, so it is skipped here.
export function resolveCaller(ctx, { useFlag = true } = {}) {
  const name = (useFlag && ctx.opts.session) || ctx.opts.as || process.env.SSTACK_SESSION;
  if (name) {
    const s = sessionByName(ctx, name);
    if (!s) throw new Exit(1, `No session named ${name} in this repo. Run \`sstack session start ${name}\`.`);
    return s;
  }
  const thread = process.env.T3CODE_THREAD_ID;
  if (thread) {
    // A session the push check made up is not a registration, so its thread names no caller.
    const s = one(ctx.db, "SELECT * FROM sessions WHERE repo_id = ? AND thread = ? AND state != 'done' AND auto = 0 ORDER BY last_seen_at DESC", ctx.repo.id, thread);
    if (s) return s;
  }
  if (ctx.info.branch && ctx.info.branch !== ctx.repo.default_branch) {
    const b = branchByName(ctx, ctx.info.branch);
    const s = b && sessionById(ctx, b.session_id);
    if (s && !s.auto) return { ...s, via: b.role_of ? 'stack' : 'branch' };
    const on = roleOwner(ctx, ctx.info.branch, revParse(ctx.cwd, 'HEAD'));
    if (on) return { ...on.session, via: 'stack' };
    if (s) return { ...s, via: 'branch' };
  }
  return null;
}

// A role's branch belongs to its session. A role (a builder, a reviewer) is not a session: it never
// runs `session start`, so its thread names no session. It works on a branch made from its lead's
// branch. So a branch no session registered itself (unknown, or held only by a session the push check
// made up) belongs to the session whose open branch it is built on. The line git wrote when the branch
// was made ("Created from <branch>") names it first: it is a fact, and a sibling stacked on the same
// lead cannot blur it. Without that line, built on means that its history holds a commit of that
// branch that is not on the default branch (true however far either branch moves on, and after a
// rebase); the nearest such branch wins. Either way, another session's work in the branch must come
// through the winner's branch: a branch that also carries work the winner does not have gives nobody.
// A session that ran `session start` is never adopted: its own registration names it first. Git reads
// only; call outside a transaction.
// Returns { session, from } or null.
export function roleOwner(ctx, branch, sha) {
  if (!sha) return null;
  const known = branchByName(ctx, branch);
  const owner = known && sessionById(ctx, known.session_id);
  if (owner && !owner.auto && owner.state !== 'done') return null;
  if (known && known.state !== 'open' && known.state !== 'gone') return null; // merged or closed: never reopened
  const leads = [];
  for (const o of openBranches(ctx)) {
    if (o.branch === branch || o.branch === ctx.repo.default_branch) continue;
    const s = sessionById(ctx, o.session_id);
    if (s && !s.auto && s.state !== 'done') leads.push({ session: s, from: o.branch, fromId: o.id, tip: branchTip(ctx.cwd, o.branch) });
  }
  const shared = leads.filter((l) => l.tip).map((l) => ({ ...l, fork: mergeBase(ctx.cwd, l.tip, sha) }))
    .filter((l) => l.fork && !isAncestor(ctx.cwd, l.fork, ctx.defRef));
  const made = createdFrom(ctx.cwd, branch);
  const named = made && leads.find((l) => made === l.from || made === `origin/${l.from}`);
  if (named) {
    const stray = shared.some((l) => l.session.id !== named.session.id && !(named.tip && isAncestor(ctx.cwd, l.fork, named.tip)));
    return stray ? null : named;
  }
  if (shared.length) {
    const nearest = shared.filter((l) => shared.every((m) => m === l || isAncestor(ctx.cwd, m.fork, l.fork)));
    return new Set(nearest.map((l) => l.session.id)).size === 1 ? nearest[0] : null;
  }
  return null;
}

// Inside a transaction. Records `name` as a role's branch of `found.session` (from roleOwner): a new
// row, or a branch the push check gave a made-up session, if it is still open. Returns the row, or null
// when the branch belongs to anyone else by now.
export function adoptBranch(ctx, name, found, worktree) {
  let b = branchByName(ctx, name);
  if (!b) {
    run(ctx.db, "INSERT INTO branches(repo_id, session_id, branch, worktree, state, added_at, role_of) VALUES (?, ?, ?, ?, 'open', ?, ?)",
      ctx.repo.id, found.session.id, name, worktree, now(), found.fromId);
  } else if (b.session_id !== found.session.id) {
    if (!sessionById(ctx, b.session_id)?.auto || b.state !== 'open') return null;
    handOver(ctx, b, found.session, b.worktree || worktree);
    run(ctx.db, 'UPDATE branches SET role_of = ? WHERE id = ?', found.fromId, b.id);
  }
  event(ctx, 'adopt', { branch: name, session: found.session.name, from: found.from });
  return branchByName(ctx, name);
}

// The branch a claim made on `b` belongs to. A role's work lands through its session's branch, so a
// claim made on a role's branch lives on that branch while it is open.
export function claimBranch(ctx, b) {
  const lead = b?.role_of && branchById(ctx, b.role_of);
  return lead?.state === 'open' ? lead : b;
}

// The calling session. A caller found through a role's branch (via 'stack') acts for its session's
// work only where the command says so (take, claim); everywhere else it is refused, so a role never
// releases, voids, queues, pauses or ends for its session, and has none of the hub's powers.
export function requireCaller(ctx, { role = false, what = 'This command' } = {}) {
  const c = ctx.caller;
  if (!c) throw new Exit(1, 'Who is calling? Run `sstack session start <name>` first, or pass --session <name>.');
  if (c.via === 'stack' && !role) {
    throw new Exit(4, `${what} is for session ${c.name} itself. This branch is ${c.name}'s because it is built on ${c.name}'s branch, so the caller here is one of its roles. Run it from ${c.name}'s own thread, or pass --as ${c.name}.`);
  }
  return c;
}

// Hub only: the caller is the hub, or its thread is the target session's lead thread.
export function hubOnly(ctx, what, target) {
  const c = requireCaller(ctx, { what });
  if (c.role === 'hub') return;
  if (target && target.lead_thread && c.thread && c.thread === target.lead_thread) return;
  throw new Exit(4, `${what} is hub only. ${c.name} is not the hub${target ? ` and not the lead of ${target.name}` : ''}. Ask your lead to run it.`);
}

export function event(ctx, command, detail) {
  run(ctx.db, 'INSERT INTO events(at, repo_id, session_id, command, detail) VALUES (?, ?, ?, ?, ?)',
    now(), ctx.repo?.id, ctx.caller?.id, command, typeof detail === 'string' ? detail : JSON.stringify(detail));
}

// The one rule for every write made for a session on a branch (claim, the push check, take,
// number import, grant, queue enter): the session is not done, and its branch, if any, is open.
// Reads fresh rows. Returns why not, with the fix, or null.
export function whyNotWork(ctx, session, branch) {
  const s = sessionById(ctx, session.id);
  if (s.state === 'done' && s.auto) return `Session ${s.name} was registered by the push check and has been taken over. Run the command again.`;
  if (s.state === 'done') return `Session ${s.name} is done. Run \`sstack session start ${s.name}\` to work again.`;
  const b = branch && branchById(ctx, branch.id);
  if (b && b.state !== 'open') {
    return `Branch ${b.branch} is ${b.state}, so it takes no new claims, numbers or queue places. Make a new branch for new work${b.state === 'merged' ? '' : `, or run \`sstack session start ${s.name}\` on it to open it again`}.`;
  }
  return null;
}

// Inside a transaction: exit 4 with the fix when whyNotWork says no.
export function mayWork(ctx, session, branch) {
  const why = whyNotWork(ctx, session, branch);
  if (why) throw new Exit(4, why);
}

// The caller's current branch row, added when missing. Null on the default branch,
// a detached head, or a branch another session owns. A done session registers no branch.
export function ensureBranch(ctx, session) {
  const name = ctx.info.branch;
  if (!name || name === ctx.repo.default_branch) return null;
  let b = branchByName(ctx, name);
  if (ctx.caller?.id === session.id && ctx.caller.via === 'stack' && !(b && b.session_id === session.id)) {
    const found = roleOwner(ctx, name, revParse(ctx.cwd, 'HEAD')); // git, read outside the transaction
    if (found?.session.id !== session.id || whyNotWork(ctx, session, null)) return null;
    b = tx(ctx.db, () => adoptBranch(ctx, name, found, ctx.info.top));
    return b?.session_id === session.id ? b : null;
  }
  if (!b) {
    if (whyNotWork(ctx, session, null)) return null;
    tx(ctx.db, () => {
      if (branchByName(ctx, name)) return;
      run(ctx.db, "INSERT INTO branches(repo_id, session_id, branch, worktree, state, added_at) VALUES (?, ?, ?, ?, 'open', ?)",
        ctx.repo.id, session.id, name, ctx.info.top, now());
      attachBranch(ctx, session, branchByName(ctx, name));
    });
    b = branchByName(ctx, name);
  }
  return b.session_id === session.id ? b : null;
}

// The branch a session's new claim or number belongs to: the branch checked out here when the
// session is the caller and owns it, else the session's only open branch, else none.
// Outside a transaction (ensureBranch writes).
export function branchFor(ctx, session) {
  const here = ctx.caller?.id === session.id ? ensureBranch(ctx, session) : null;
  if (here) return here;
  const open = all(ctx.db, "SELECT * FROM branches WHERE repo_id = ? AND session_id = ? AND state = 'open' ORDER BY id", ctx.repo.id, session.id);
  return open.length === 1 ? open[0] : null;
}

// Inside a transaction, whenever a branch is registered to a session (session start, ensureBranch,
// the push check): the session's claims and held numbers that have no branch yet attach to it,
// so a merge of that branch releases and lands them.
export function attachBranch(ctx, session, b) {
  run(ctx.db, 'UPDATE claims SET branch_id = ? WHERE repo_id = ? AND session_id = ? AND branch_id IS NULL AND released_at IS NULL', b.id, ctx.repo.id, session.id);
  run(ctx.db, "UPDATE numbers SET branch = ? WHERE repo_id = ? AND session_id = ? AND branch IS NULL AND state = 'held' AND source != 'seen'", b.branch, ctx.repo.id, session.id);
}

// Inside a transaction. Session `s` takes over branch `b` from a session the push check made up
// (or a finished one): every live row of the branch. Tables with a session or branch column:
// branches, claims, numbers, queue and slots move here; checks and events are history and stay.
// Only the queue entry on `b` itself moves: an entry's branch is its PR's head, never a guess.
// What the old owner holds with no branch belongs to `b` when `b` is its only open branch.
// A claim on an area `s` already holds is folded into s's own claim, which then belongs to the branch.
// An old push-registered owner with no open branch left is done.
export function handOver(ctx, b, s, worktree) {
  const t = now();
  const old = sessionById(ctx, b.session_id);
  const alone = !!old && !one(ctx.db, "SELECT 1 FROM branches WHERE session_id = ? AND state = 'open' AND id != ?", old.id, b.id);
  if (alone) attachBranch(ctx, old, b); // a queue entry is never attached by session: its branch is its PR's head
  run(ctx.db, "UPDATE branches SET session_id = ?, worktree = ?, state = 'open', ended_at = NULL, role_of = NULL WHERE id = ?", s.id, worktree, b.id);
  for (const c of all(ctx.db, 'SELECT * FROM claims WHERE branch_id = ? AND released_at IS NULL AND session_id != ?', b.id, s.id)) {
    const mine = one(ctx.db, 'SELECT * FROM claims WHERE repo_id = ? AND area = ? AND session_id = ? AND released_at IS NULL', ctx.repo.id, c.area, s.id);
    if (mine) {
      run(ctx.db, 'UPDATE claims SET released_at = ?, release_reason = ? WHERE id = ?', t, `handed to ${s.name}, who holds it already`, c.id);
      if (!mine.branch_id) run(ctx.db, 'UPDATE claims SET branch_id = ? WHERE id = ?', b.id, mine.id);
    } else {
      run(ctx.db, 'UPDATE claims SET session_id = ? WHERE id = ?', s.id, c.id);
    }
  }
  run(ctx.db, "UPDATE numbers SET session_id = ? WHERE repo_id = ? AND branch = ? AND state = 'held'", s.id, ctx.repo.id, b.branch);
  run(ctx.db, `UPDATE queue SET session_id = ? WHERE branch_id = ? AND ${LIVE_QUEUE}`, s.id, b.id);
  if (old && b.worktree) {
    run(ctx.db, 'UPDATE slots SET session_id = ? WHERE session_id = ? AND (cwd = ? OR substr(cwd, 1, ?) = ?)', s.id, old.id, b.worktree, b.worktree.length + 1, `${b.worktree}/`);
  }
  if (old?.auto && alone) run(ctx.db, "UPDATE sessions SET state = 'done', ended_at = ? WHERE id = ?", t, old.id);
  attachBranch(ctx, s, b);
}

const LIVE_QUEUE = "state IN ('waiting','turn','stalled')";

// Ends a branch: merged, closed or gone. Inside the caller's transaction. `pr` is the PR whose fact on
// GitHub (merged or closed) ended it. Only that PR's queue entry ends: a queue entry ends by its own
// PR's fact (or leave, or its session's done), never because a branch row it was filed under ended.
export function endBranch(ctx, b, state, why, pr = null) {
  const t = now();
  run(ctx.db, 'UPDATE branches SET state = ?, ended_at = ? WHERE id = ?', state, t, b.id);
  run(ctx.db, 'UPDATE claims SET released_at = ?, release_reason = ? WHERE branch_id = ? AND released_at IS NULL', t, `branch ${state}`, b.id);
  if (state === 'merged') run(ctx.db, "UPDATE numbers SET state = 'landed' WHERE repo_id = ? AND branch = ? AND state = 'held'", ctx.repo.id, b.branch);
  if (pr) {
    run(ctx.db, `UPDATE queue SET state = ?, ended_at = ? WHERE repo_id = ? AND pr = ? AND ${LIVE_QUEUE}`,
      state === 'merged' ? 'merged' : 'left', t, ctx.repo.id, pr);
  }
  event(ctx, 'branch-end', { branch: b.branch, state, why, pr: pr ?? null });
}

const askDue = (b) => !b.checked_at || Date.now() - Date.parse(b.checked_at) >= 60000;

// Asks GitHub in one go about every branch factCheck would ask about, for a caller that checks many.
// Null when gh does not name its repo: factCheck then asks per branch.
export function askGitHub(ctx, branches) {
  const due = branches.filter((b) => askDue(b) && sessionById(ctx, b.session_id)?.state !== 'done').map((b) => b.branch);
  if (!due.length) return { at: now(), prs: new Map() };
  const repo = baseRepo(ctx.cwd);
  return repo && { at: now(), prs: prsForBranches(ctx.cwd, repo, due) };
}

// Checks a holder's branch against facts (design section 7). Releases it when its PR merged
// or closed, its branch is gone, or its session is done. Returns the reason, or null when it stands.
// GitHub is asked at most once per branch per 60 s (branches.checked_at).
// A branch that is not open has nothing left here: endBranch released it, and claimAreas releases any leftover.
// `asked` is what askGitHub got, with the time it asked: a branch it left out is not asked about here.
export function factCheck(ctx, b, asked = null) {
  if (!b || b.state !== 'open') return null;
  const owner = sessionById(ctx, b.session_id);
  let state = null;
  let why = null;
  let prNo = null;
  if (owner?.state === 'done') { state = 'closed'; why = `session ${owner.name} is done`; }
  if (!state && (asked ? asked.prs.has(b.branch) : askDue(b))) {
    const pr = asked ? asked.prs.get(b.branch) : prForBranch(ctx.cwd, b.branch);
    tx(ctx.db, () => run(ctx.db, 'UPDATE branches SET checked_at = ?, pr = COALESCE(?, pr) WHERE id = ?', asked ? asked.at : now(), pr?.number, b.id));
    if (pr?.state === 'MERGED') { state = 'merged'; why = `PR #${pr.number} merged`; prNo = pr.number; }
    if (pr?.state === 'CLOSED') { state = 'closed'; why = `PR #${pr.number} closed`; prNo = pr.number; }
  }
  if (!state && branchGone(ctx.info, b.branch)) { state = 'gone'; why = 'branch is gone locally and on origin'; }
  if (!state) return null;
  tx(ctx.db, () => {
    const fresh = branchById(ctx, b.id);
    if (fresh.state === 'open') endBranch(ctx, fresh, state, why, prNo);
  });
  return why;
}

// Areas named on the command line: an area name, or a path mapped to its areas.
export function resolveAreas(ctx, args) {
  const out = new Map();
  for (const arg of args) {
    const byName = ctx.areas.find((a) => a.name === arg);
    if (byName) { out.set(byName.name, byName); continue; }
    const rel = relative(ctx.info.top, resolve(ctx.cwd, arg)).split('\\').join('/');
    const hits = areasForFile(ctx.areas, rel);
    if (!hits.length) throw new Exit(1, `${arg} is not an area and no area covers it. Areas: ${ctx.areas.map((a) => a.name).join(', ') || 'none'}.`);
    for (const a of hits) out.set(a.name, a);
  }
  return [...out.values()];
}

export const activeClaims = (ctx, area) => all(ctx.db,
  'SELECT * FROM claims WHERE repo_id = ? AND area = ? AND released_at IS NULL ORDER BY id', ctx.repo.id, area);

// Who holds a `one` area against `session`: every live `one` claim by another session, granted or not.
// The one rule for claim, the push check and grant. Only `grant` lets a second holder in.
export const otherHolders = (ctx, area, session) =>
  activeClaims(ctx, area).filter((c) => c.mode === 'one' && c.session_id !== session.id);

export function clashText(ctx, claim, caller) {
  const s = sessionById(ctx, claim.session_id) || {};
  const b = branchById(ctx, claim.branch_id);
  return [
    `${claim.area} is held by ${s.name}`,
    `  branch  ${b?.branch || 'none'}   PR ${b?.pr ? `#${b.pr}` : 'none'}   since ${shortTime(claim.taken_at)}   last seen ${ago(s.last_seen_at)}`,
    `  thread  ${s.thread || 'none'}`,
    `  note    ${claim.note || 'none'}`,
    `Ask your lead (${caller?.lead_thread || 'none'}) who goes first. Nothing was claimed.`,
  ].join('\n');
}

// Why a live claim no longer stands, without asking GitHub: its session is done or its branch is not open.
function deadClaim(ctx, c) {
  const s = sessionById(ctx, c.session_id);
  if (s?.state === 'done') return `session ${s.name} done`;
  const b = branchById(ctx, c.branch_id);
  return b && b.state !== 'open' ? `branch ${b.state}` : null;
}

// Takes areas for one or more requests [{ session, areas, branch, note }]: all of them, or none.
// `one` areas allow one plain holder. In the same transaction, a holder whose session is done or
// whose branch is not open is released and the area goes on. A live holder is a clash. Then each
// clashing holder's branch is checked against GitHub (factCheck); the claim is tried again only
// when that released one of those claim rows, so nothing loops on an unchanged row.
// Returns per request { taken, clashes (claim rows), notes }. With any clash, or dryRun, nothing is
// claimed (the push check runs dry when its numbers fail, to name holders). Exit 4 when a request
// breaks the work rule (whyNotWork).
export function claimAreas(ctx, reqs, { command = 'claim', dryRun = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = tx(ctx.db, () => {
      const t = now();
      const first = new Map(); // a `one` area -> the request in this call that takes it
      const clashes = reqs.map((q) => {
        mayWork(ctx, q.session, q.branch);
        const out = [];
        for (const a of q.areas) {
          if (a.mode !== 'one' || activeClaims(ctx, a.name).some((c) => c.session_id === q.session.id)) continue;
          for (const c of otherHolders(ctx, a.name, q.session)) {
            const dead = deadClaim(ctx, c);
            if (dead) run(ctx.db, 'UPDATE claims SET released_at = ?, release_reason = ? WHERE id = ?', t, dead, c.id);
            else out.push(c);
          }
          const p = first.get(a.name);
          if (!p) first.set(a.name, q);
          else if (p.session.id !== q.session.id) {
            out.push({ area: a.name, session_id: p.session.id, branch_id: p.branch?.id, note: 'wanted by another branch in this same push' });
          }
        }
        return out;
      });
      if (dryRun || clashes.some((c) => c.length)) return { clashes, taken: reqs.map(() => []) };
      const taken = reqs.map((q) => {
        const mine = [];
        for (const a of q.areas) {
          if (activeClaims(ctx, a.name).some((c) => c.session_id === q.session.id)) continue;
          run(ctx.db, 'INSERT INTO claims(repo_id, area, mode, branch_id, session_id, note, taken_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            ctx.repo.id, a.name, a.mode, q.branch?.id, q.session.id, q.note, t);
          mine.push(a.name);
        }
        if (mine.length) event(ctx, command, { session: q.session.name, branch: q.branch?.branch ?? null, areas: mine });
        return mine;
      });
      return { clashes, taken };
    }, 'claim');
    const live = res.clashes.flat().filter((c) => c.id);
    if (live.length && attempt < 4) {
      for (const b of new Set(live.map((c) => c.branch_id))) factCheck(ctx, branchById(ctx, b));
      if (live.some((c) => one(ctx.db, 'SELECT released_at FROM claims WHERE id = ?', c.id).released_at)) continue;
    }
    const clashed = res.clashes.some((c) => c.length);
    return reqs.map((q, i) => ({
      taken: res.taken[i],
      clashes: res.clashes[i],
      notes: afterClaimNotes(ctx, q.session, clashed ? q.areas.filter((a) => a.mode === 'many') : q.areas, q.branch),
    }));
  }
}

// After a claim: other open branches that change a `one` area without holding it,
// and for `many` areas the other holders and the onConflict advice.
function afterClaimNotes(ctx, session, areas, branch) {
  const notes = [];
  const others = openBranches(ctx).filter((b) => b.id !== branch?.id && b.session_id !== session.id);
  for (const a of areas) {
    if (a.mode === 'one') {
      for (const b of others) {
        if (branchFiles(ctx.cwd, ctx.defRef, b.branch).some((f) => a.res.some((r) => r.test(f)))) {
          notes.push(`${a.name}: branch ${b.branch} (${sessionById(ctx, b.session_id)?.name}) also changes it without holding it. It fails at its next push.`);
        }
      }
    } else {
      const holders = activeClaims(ctx, a.name).filter((c) => c.session_id !== session.id).map((c) => sessionById(ctx, c.session_id)?.name);
      if (holders.length) notes.push(`${a.name}: also held by ${holders.join(', ')}.${a.onConflict ? ` ${a.onConflict}` : ''}`);
    }
  }
  return notes;
}
