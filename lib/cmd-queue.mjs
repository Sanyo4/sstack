// The merge queue: enter, wait, turn, done, leave, order.
// One PR per repo holds the turn; the unique index queue_one_turn allows nothing else.
import { one, all, run, tx } from './db.mjs';
import { branchFiles } from './git.mjs';
import { prView, prForBranch } from './gh.mjs';
import {
  context, requireCaller, hubOnly, event, branchFor, mayWork, endBranch,
  sessionById, branchById, branchByName, openBranches,
} from './context.mjs';
import { slotState } from './slots.mjs';
import { Exit, now, sleep, pollMs } from './util.mjs';

export const STALL_MS = 45 * 60 * 1000;
const ACTIVE = "state IN ('waiting','turn','stalled')";

const activeEntry = (ctx, pr) => one(ctx.db, `SELECT * FROM queue WHERE repo_id = ? AND pr = ? AND ${ACTIVE}`, ctx.repo.id, pr);

function afterDone(ctx, pr) {
  if (!pr) return true;
  if (activeEntry(ctx, pr)) return false;
  if (one(ctx.db, "SELECT 1 FROM queue WHERE repo_id = ? AND pr = ? AND state IN ('merged','left')", ctx.repo.id, pr)) return true;
  return !!one(ctx.db, "SELECT 1 FROM branches WHERE repo_id = ? AND pr = ? AND state IN ('merged','closed','gone')", ctx.repo.id, pr);
}

// Inside a transaction. Stalls a turn nobody has touched for 45 minutes, then gives the
// turn to the oldest waiting entry whose --after PR has merged or left.
export function advanceQueue(ctx) {
  const t = now();
  const turn = one(ctx.db, "SELECT * FROM queue WHERE repo_id = ? AND state = 'turn'", ctx.repo.id);
  if (turn) {
    const s = sessionById(ctx, turn.session_id);
    const last = Math.max(...[turn.beat_at, turn.turn_at, s?.last_seen_at].filter(Boolean).map(Date.parse));
    // Only a live slot counts as running a check (the same rule run-check's waiters use).
    const checking = all(ctx.db, 'SELECT * FROM slots WHERE session_id = ?', turn.session_id).some((sl) => slotState(sl) === 'live');
    if (checking || Date.now() - last < STALL_MS) return turn;
    run(ctx.db, "UPDATE queue SET state = 'stalled' WHERE id = ?", turn.id);
    event(ctx, 'queue stall', { pr: turn.pr, session: s?.name });
  }
  for (const e of all(ctx.db, "SELECT * FROM queue WHERE repo_id = ? AND state = 'waiting' ORDER BY entered_at, id", ctx.repo.id)) {
    if (!afterDone(ctx, e.after_pr)) continue;
    run(ctx.db, "UPDATE queue SET state = 'turn', turn_at = ?, beat_at = ? WHERE id = ?", t, t, e.id);
    event(ctx, 'queue turn', { pr: e.pr });
    return { ...e, state: 'turn' };
  }
  return null;
}

// Every PR number on the command line (--pr, --after) goes through here: a whole number above 0.
function prNumber(value, flag) {
  const pr = /^\d+$/.test(String(value ?? '')) ? Number(value) : NaN;
  if (!Number.isInteger(pr) || pr <= 0) throw new Exit(1, `Pass a PR number: ${flag} <n>, not ${value ?? 'nothing'}.`);
  return pr;
}
const prArg = (opts) => prNumber(opts.pr, '--pr');

function position(ctx, entry) {
  if (entry.state === 'turn') return 'It is your turn.';
  const turn = one(ctx.db, "SELECT pr FROM queue WHERE repo_id = ? AND state = 'turn'", ctx.repo.id);
  const ahead = one(ctx.db, "SELECT COUNT(*) AS c FROM queue WHERE repo_id = ? AND state = 'waiting' AND (entered_at < ? OR (entered_at = ? AND id < ?))",
    ctx.repo.id, entry.entered_at, entry.entered_at, entry.id).c;
  return `Waiting. Turn: ${turn ? `PR #${turn.pr}` : 'nobody'}. Ahead of you: ${ahead}.${entry.after_pr ? ` Waits for PR #${entry.after_pr}.` : ''}`;
}

// A queue entry belongs to the session that entered it. Another session asking about it, or entering
// the same PR, gets exit 3 naming the owner, and nothing changes.
function ownEntry(ctx, me, e) {
  if (!e || e.session_id === me.id) return;
  const s = sessionById(ctx, e.session_id);
  throw new Exit(3, `PR #${e.pr} is in the queue for session ${s?.name || 'unknown'} (thread ${s?.thread || 'none'}). Nothing changed. Check the PR number${me.role === 'hub' ? '' : ', or ask your lead'}.`);
}

export function queueEnter(opts) {
  const ctx = context(opts);
  const me = requireCaller(ctx);
  const pr = prArg(opts);
  const after = opts.after === undefined ? null : prNumber(opts.after, '--after');
  const branch = branchFor(ctx, me);
  const entry = tx(ctx.db, () => {
    mayWork(ctx, me, branch);
    ownEntry(ctx, me, activeEntry(ctx, pr));
    if (branch) run(ctx.db, 'UPDATE branches SET pr = ? WHERE id = ?', pr, branch.id);
    if (!activeEntry(ctx, pr)) {
      run(ctx.db, "INSERT INTO queue(repo_id, pr, branch_id, session_id, after_pr, state, entered_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?)",
        ctx.repo.id, pr, branch?.id, me.id, after, now());
      event(ctx, 'queue enter', { pr, after });
    }
    advanceQueue(ctx);
    return activeEntry(ctx, pr);
  }, 'queue-enter');
  return { text: `PR #${pr} is in the queue. ${position(ctx, entry)}`, data: { pr, state: entry.state } };
}

// The turn holder's PR merged outside `queue done`: the next waiter sees it on GitHub and hands the turn on.
// The branch is the entry's, else the PR's head branch (the same lookup as queue done).
function checkTurnHolder(ctx) {
  const turn = one(ctx.db, "SELECT * FROM queue WHERE repo_id = ? AND state = 'turn'", ctx.repo.id);
  if (!turn || (turn.checked_at && Date.now() - Date.parse(turn.checked_at) < 60000)) return;
  const known = branchById(ctx, turn.branch_id);
  const pr = prView(ctx.cwd, turn.pr) || (known ? prForBranch(ctx.cwd, known.branch) : null);
  tx(ctx.db, () => {
    run(ctx.db, 'UPDATE queue SET checked_at = ? WHERE id = ?', now(), turn.id);
    const fresh = one(ctx.db, 'SELECT * FROM queue WHERE id = ?', turn.id);
    if (pr?.state !== 'MERGED' || fresh.state !== 'turn') return;
    const b = branchById(ctx, fresh.branch_id) || (pr.headRefName && branchByName(ctx, pr.headRefName));
    if (b && b.state === 'open') endBranch(ctx, b, 'merged', `PR #${turn.pr} merged outside the queue`);
    run(ctx.db, "UPDATE queue SET state = 'merged', ended_at = ? WHERE id = ? AND state = 'turn'", now(), turn.id);
    advanceQueue(ctx);
  }, 'queue-handover');
}

// One step for this PR: hand on a dead turn, take a free turn, report. Returns the entry.
function step(ctx, pr) {
  checkTurnHolder(ctx);
  return tx(ctx.db, () => {
    const e = activeEntry(ctx, pr);
    if (!e) return null;
    if (e.state === 'stalled') run(ctx.db, "UPDATE queue SET state = 'waiting' WHERE id = ?", e.id); // a slow live session waits again
    advanceQueue(ctx);
    const fresh = activeEntry(ctx, pr);
    if (fresh.state === 'turn') run(ctx.db, 'UPDATE queue SET beat_at = ? WHERE id = ?', now(), fresh.id);
    return fresh;
  }, 'queue-step');
}

const notQueued = (pr) => new Exit(4, `PR #${pr} is not in the queue. Run \`sstack queue enter --pr ${pr}\`.`);

export async function queueWait(opts) {
  const ctx = context(opts);
  const me = requireCaller(ctx);
  const pr = prArg(opts);
  ownEntry(ctx, me, activeEntry(ctx, pr));
  let told = false;
  for (;;) {
    const e = step(ctx, pr);
    if (!e) throw notQueued(pr);
    if (e.state === 'turn') return { text: `PR #${pr}: it is your turn. Fetch, sync if behind, run the merge checks, merge, then \`sstack queue done --pr ${pr}\`.`, data: { pr, turn: true } };
    if (!told) { process.stderr.write(`PR #${pr}: ${position(ctx, e)}\n`); told = true; }
    await sleep(pollMs());
  }
}

export function queueTurn(opts) {
  const ctx = context(opts);
  const me = requireCaller(ctx);
  const pr = prArg(opts);
  ownEntry(ctx, me, activeEntry(ctx, pr));
  const e = step(ctx, pr);
  if (!e) throw notQueued(pr);
  if (e.state === 'turn') return { text: `PR #${pr}: it is your turn.`, data: { pr, turn: true } };
  const turn = one(ctx.db, "SELECT * FROM queue WHERE repo_id = ? AND state = 'turn'", ctx.repo.id);
  const holder = turn ? sessionById(ctx, turn.session_id) : null;
  throw new Exit(3, turn
    ? `PR #${turn.pr} has the turn (session ${holder?.name}, thread ${holder?.thread || 'none'}). Run \`sstack queue wait --pr ${pr}\`.`
    : `Nobody has the turn yet. PR #${pr} waits for PR #${e.after_pr}.`, { pr, turn: turn?.pr ?? null });
}

// After the merge: confirm on GitHub, release the branch's claims, land its numbers, hand the turn on,
// and name the sessions whose open branches touch the merged files.
export function queueDone(opts) {
  const ctx = context(opts);
  requireCaller(ctx);
  const pr = prArg(opts);
  const view = prView(ctx.cwd, pr);
  if (!view) throw new Exit(1, `Could not read PR #${pr} from GitHub (gh). Nothing was changed.`);
  if (view.state !== 'MERGED') throw new Exit(4, `PR #${pr} is ${String(view.state).toLowerCase()} on GitHub, not merged. Merge it first, or run \`sstack queue leave --pr ${pr}\`.`);
  const files = (view.files || []).map((f) => f.path);
  const merged = tx(ctx.db, () => {
    const e = activeEntry(ctx, pr);
    const b = (e && branchById(ctx, e.branch_id)) || (view.headRefName && branchByName(ctx, view.headRefName))
      || one(ctx.db, 'SELECT * FROM branches WHERE repo_id = ? AND pr = ?', ctx.repo.id, pr);
    if (b && b.state === 'open') endBranch(ctx, b, 'merged', `PR #${pr} merged`);
    if (e) run(ctx.db, "UPDATE queue SET state = 'merged', ended_at = ? WHERE id = ?", now(), e.id);
    event(ctx, 'queue done', { pr, branch: b?.branch });
    advanceQueue(ctx);
    return b;
  }, 'queue-done');
  const touched = openBranches(ctx)
    .map((b) => ({ b, hit: branchFiles(ctx.cwd, ctx.defRef, b.branch).filter((f) => files.includes(f)) }))
    .filter((x) => x.hit.length)
    .map(({ b, hit }) => { const s = sessionById(ctx, b.session_id); return { session: s?.name, thread: s?.thread, branch: b.branch, files: hit }; });
  const next = one(ctx.db, "SELECT pr FROM queue WHERE repo_id = ? AND state = 'turn'", ctx.repo.id);
  const lines = [`PR #${pr} merged. Branch ${merged?.branch || 'unknown'} closed out. Next turn: ${next ? `PR #${next.pr}` : 'nobody'}.`];
  lines.push(touched.length ? 'Sessions whose branches touch the merged files:' : 'No open branch touches the merged files.');
  for (const t of touched) lines.push(`  ${t.session}  thread ${t.thread || 'none'}  branch ${t.branch}  ${t.files.slice(0, 5).join(', ')}`);
  return { text: lines.join('\n'), data: { pr, branch: merged?.branch, next: next?.pr ?? null, touched } };
}

export function queueLeave(opts) {
  const ctx = context(opts);
  const me = requireCaller(ctx);
  const pr = prArg(opts);
  tx(ctx.db, () => {
    const e = activeEntry(ctx, pr);
    if (!e) throw notQueued(pr);
    if (e.session_id !== me.id) hubOnly(ctx, `Taking PR #${pr} out of the queue for another session`, sessionById(ctx, e.session_id));
    run(ctx.db, "UPDATE queue SET state = 'left', ended_at = ? WHERE id = ?", now(), e.id);
    event(ctx, 'queue leave', { pr });
    advanceQueue(ctx);
  }, 'queue-leave');
  return { text: `PR #${pr} left the queue.`, data: { pr } };
}

// Hub only. PR n waits until PR m has merged or left.
export function queueOrder(opts) {
  const ctx = context(opts);
  const pr = prArg(opts);
  if (opts.after === undefined) throw new Exit(1, 'Usage: sstack queue order --pr <n> --after <m>');
  const after = prNumber(opts.after, '--after');
  const e = activeEntry(ctx, pr);
  hubOnly(ctx, 'queue order', e ? sessionById(ctx, e.session_id) : null);
  tx(ctx.db, () => {
    const fresh = activeEntry(ctx, pr);
    if (!fresh) throw notQueued(pr);
    run(ctx.db, 'UPDATE queue SET after_pr = ? WHERE id = ?', after, fresh.id);
    if (fresh.state === 'turn' && !afterDone(ctx, after)) run(ctx.db, "UPDATE queue SET state = 'waiting' WHERE id = ?", fresh.id);
    event(ctx, 'queue order', { pr, after });
    advanceQueue(ctx);
  }, 'queue-order');
  return { text: `PR #${pr} now waits for PR #${after}.`, data: { pr, after } };
}
