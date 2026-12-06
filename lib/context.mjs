// What every command needs: the state file, the repo, repo data, and who is calling.
// Also the shared write paths: facts about a holder, ending a branch, taking areas.
import { relative, resolve } from 'node:path';
import { openDb, one, all, run, tx } from './db.mjs';
import { repoInfo, defaultRef, readRepoData, areaMatchers, areasForFile, branchGone, branchFiles } from './git.mjs';
import { prForBranch } from './gh.mjs';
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
    const s = one(ctx.db, "SELECT * FROM sessions WHERE repo_id = ? AND thread = ? AND state != 'done' ORDER BY last_seen_at DESC", ctx.repo.id, thread);
    if (s) return s;
  }
  if (ctx.info.branch) {
    const b = branchByName(ctx, ctx.info.branch);
    const s = b && sessionById(ctx, b.session_id);
    if (s) return { ...s, via: 'branch' };
  }
  return null;
}

export function requireCaller(ctx) {
  if (!ctx.caller) throw new Exit(1, 'Who is calling? Run `sstack session start <name>` first, or pass --session <name>.');
  return ctx.caller;
}

// Hub only: the caller is the hub, or its thread is the target session's lead thread.
export function hubOnly(ctx, what, target) {
  const c = requireCaller(ctx);
  if (c.role === 'hub') return;
  if (target && target.lead_thread && c.thread && c.thread === target.lead_thread) return;
  throw new Exit(4, `${what} is hub only. ${c.name} is not the hub${target ? ` and not the lead of ${target.name}` : ''}. Ask your lead to run it.`);
}

export function event(ctx, command, detail) {
  run(ctx.db, 'INSERT INTO events(at, repo_id, session_id, command, detail) VALUES (?, ?, ?, ?, ?)',
    now(), ctx.repo?.id, ctx.caller?.id, command, typeof detail === 'string' ? detail : JSON.stringify(detail));
}

// The caller's current branch row, added when missing. Null on the default branch,
// a detached head, or a branch another session owns.
export function ensureBranch(ctx, session) {
  const name = ctx.info.branch;
  if (!name || name === ctx.repo.default_branch) return null;
  let b = branchByName(ctx, name);
  if (!b) {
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
// (or a finished one): the branch, its live claims and its held numbers. A claim on an area `s`
// already holds is folded into s's own claim, which then belongs to the branch.
export function handOver(ctx, b, s, worktree) {
  const t = now();
  run(ctx.db, "UPDATE branches SET session_id = ?, worktree = ?, state = 'open', ended_at = NULL WHERE id = ?", s.id, worktree, b.id);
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
  attachBranch(ctx, s, b);
}

// Ends a branch: merged, closed or gone. Inside the caller's transaction.
export function endBranch(ctx, b, state, why) {
  const t = now();
  run(ctx.db, 'UPDATE branches SET state = ?, ended_at = ? WHERE id = ?', state, t, b.id);
  run(ctx.db, 'UPDATE claims SET released_at = ?, release_reason = ? WHERE branch_id = ? AND released_at IS NULL', t, `branch ${state}`, b.id);
  if (state === 'merged') {
    run(ctx.db, "UPDATE numbers SET state = 'landed' WHERE repo_id = ? AND branch = ? AND state = 'held'", ctx.repo.id, b.branch);
    run(ctx.db, "UPDATE queue SET state = 'merged', ended_at = ? WHERE branch_id = ? AND state IN ('waiting','turn','stalled')", t, b.id);
  } else {
    run(ctx.db, "UPDATE queue SET state = 'left', ended_at = ? WHERE branch_id = ? AND state IN ('waiting','turn','stalled')", t, b.id);
  }
  event(ctx, 'branch-end', { branch: b.branch, state, why });
}

// Checks a holder's branch against facts (design section 7). Releases it when its PR merged
// or closed, its branch is gone, or its session is done. Returns the reason, or null when it stands.
// GitHub is asked at most once per branch per 60 s (branches.checked_at).
export function factCheck(ctx, b) {
  if (!b) return null;
  if (b.state !== 'open') return b.state;
  const owner = sessionById(ctx, b.session_id);
  let state = null;
  let why = null;
  if (owner?.state === 'done') { state = 'closed'; why = `session ${owner.name} is done`; }
  if (!state && (!b.checked_at || Date.now() - Date.parse(b.checked_at) >= 60000)) {
    const pr = prForBranch(ctx.cwd, b.branch);
    tx(ctx.db, () => run(ctx.db, 'UPDATE branches SET checked_at = ?, pr = COALESCE(?, pr) WHERE id = ?', now(), pr?.number, b.id));
    if (pr?.state === 'MERGED') { state = 'merged'; why = `PR #${pr.number} merged`; }
    if (pr?.state === 'CLOSED') { state = 'closed'; why = `PR #${pr.number} closed`; }
  }
  if (!state && branchGone(ctx.info, b.branch)) { state = 'gone'; why = 'branch is gone locally and on origin'; }
  if (!state) return null;
  tx(ctx.db, () => {
    const fresh = branchById(ctx, b.id);
    if (fresh.state === 'open') endBranch(ctx, fresh, state, why);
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

// Takes every named area for a session, or none. `one` areas allow one plain holder;
// a holder that facts show is finished is released first. Each attempt is one transaction.
// Returns { taken: [area names], notes: [lines] }. Throws Exit 3 on a clash.
// With dryRun it decides the same way and writes no claim (the push check when its numbers fail).
export function claimAreas(ctx, session, areas, { note, branch, command = 'claim', dryRun = false } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = tx(ctx.db, () => {
      const clashes = [];
      for (const a of areas) {
        if (a.mode !== 'one') continue;
        const mine = activeClaims(ctx, a.name).some((c) => c.session_id === session.id);
        if (!mine) clashes.push(...otherHolders(ctx, a.name, session));
      }
      if (clashes.length || dryRun) return { clashes };
      const taken = [];
      for (const a of areas) {
        if (activeClaims(ctx, a.name).some((c) => c.session_id === session.id)) continue;
        run(ctx.db, 'INSERT INTO claims(repo_id, area, mode, branch_id, session_id, note, taken_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          ctx.repo.id, a.name, a.mode, branch?.id, session.id, note, now());
        taken.push(a.name);
      }
      if (taken.length) event(ctx, command, { session: session.name, areas: taken });
      return { taken, clashes: [] };
    }, 'claim');
    if (!result.clashes.length) return { taken: result.taken || [], notes: afterClaimNotes(ctx, session, areas, branch) };
    let freed = false;
    for (const c of result.clashes) if (factCheck(ctx, branchById(ctx, c.branch_id)) || sessionById(ctx, c.session_id)?.state === 'done') freed = true;
    if (!freed) {
      throw new Exit(3, result.clashes.map((c) => clashText(ctx, c, session)).join('\n\n'), {
        clashes: result.clashes.map((c) => ({ area: c.area, holder: sessionById(ctx, c.session_id)?.name })),
        notes: afterClaimNotes(ctx, session, areas.filter((a) => a.mode === 'many'), branch),
      });
    }
  }
  throw new Exit(3, 'The areas kept changing hands. Try again.');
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
