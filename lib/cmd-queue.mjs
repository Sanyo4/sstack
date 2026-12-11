// The merge queue: enter, wait, turn, batch, done, leave, order.
// The turn rule: a PR holds a turn when no PR holding a turn, and no PR ahead of it in the queue,
// changes a file it changes. In `batch` mode (the Merge queue setting) that lets every PR without
// an overlap merge at once. In `serial` mode every PR overlaps every other, so one PR holds the turn.
// Writes are BEGIN IMMEDIATE transactions, so advanceQueue never runs twice at once.
// A queue entry belongs to its PR's own head branch (one live entry per branch, queue_one_per_branch).
import { one, all, run, tx } from './db.mjs';
import { git, branchFiles, branchTip, mergeBase, diffFiles, revParse, remoteTip } from './git.mjs';
import { prView } from './gh.mjs';
import {
  context, requireCaller, hubOnly, event, mayWork, endBranch, handOver,
  sessionById, branchById, branchByName, openBranches,
} from './context.mjs';
import { slotState } from './slots.mjs';
import { mergeQueueMode } from './settings.mjs';
import { Exit, now, sleep, pollMs } from './util.mjs';

export const STALL_MS = 45 * 60 * 1000;
const ACTIVE = "state IN ('waiting','turn','stalled')";

const activeEntry = (ctx, pr) => one(ctx.db, `SELECT * FROM queue WHERE repo_id = ? AND pr = ? AND ${ACTIVE}`, ctx.repo.id, pr);
const turnRows = (ctx) => all(ctx.db, "SELECT * FROM queue WHERE repo_id = ? AND state = 'turn' ORDER BY entered_at, id", ctx.repo.id);
const liveRows = (ctx) => all(ctx.db, `SELECT * FROM queue WHERE repo_id = ? AND ${ACTIVE} ORDER BY entered_at, id`, ctx.repo.id);

// The Merge queue setting for this repo. The repo's instruction files on its default branch may
// narrow it to serial. Read once per command.
export function queueMode(ctx) {
  if (!ctx.mergeQueue) {
    const text = ['AGENTS.md', 'CLAUDE.md'].map((f) => git(ctx.cwd, ['show', `${ctx.defRef}:${f}`], { allowFail: true }) || '').join('\n');
    ctx.mergeQueue = mergeQueueMode(text);
  }
  return ctx.mergeQueue;
}

const filesOf = (e) => (e.files == null ? null : JSON.parse(e.files));

// The files two entries both change. Serial: every pair overlaps. Unknown files overlap everything.
function shared(mode, a, b) {
  if (mode === 'serial') return ['(serial)'];
  const fa = filesOf(a);
  const fb = filesOf(b);
  if (!fa || !fb) return ['(files unknown)'];
  const set = new Set(fa);
  return fb.filter((f) => set.has(f));
}

function afterDone(ctx, pr) {
  if (!pr) return true;
  if (activeEntry(ctx, pr)) return false;
  if (one(ctx.db, "SELECT 1 FROM queue WHERE repo_id = ? AND pr = ? AND state IN ('merged','left')", ctx.repo.id, pr)) return true;
  return !!one(ctx.db, "SELECT 1 FROM branches WHERE repo_id = ? AND pr = ? AND state IN ('merged','closed','gone')", ctx.repo.id, pr);
}

// The one turn rule, read only. Walks waiting entries oldest first. An entry whose --after PR is
// still open is skipped. Any other entry gets a turn unless it shares a file with a turn holder or
// with an earlier waiting entry that did not get one. Returns { give, why } where why maps a
// waiting entry's id to what it waits for.
function plan(ctx, mode, turns, waiting) {
  const held = [...turns];
  const ahead = [];
  const give = [];
  const why = new Map();
  for (const e of waiting) {
    if (!afterDone(ctx, e.after_pr)) { why.set(e.id, [{ after: e.after_pr }]); continue; }
    const blockers = [...held, ...ahead].map((o) => ({ pr: o.pr, files: shared(mode, o, e) })).filter((x) => x.files.length);
    if (blockers.length) { why.set(e.id, blockers); ahead.push(e); continue; }
    give.push(e);
    held.push(e);
  }
  return { give, why };
}

// Inside a transaction. Stalls each turn nobody has touched for 45 minutes, then gives a turn to
// every waiting entry the turn rule allows. Returns the entries that hold a turn.
export function advanceQueue(ctx) {
  const t = now();
  const mode = queueMode(ctx).mode;
  const turns = [];
  for (const turn of turnRows(ctx)) {
    const s = sessionById(ctx, turn.session_id);
    const last = Math.max(...[turn.beat_at, turn.turn_at, s?.last_seen_at].filter(Boolean).map(Date.parse));
    // Only a live slot counts as running a check (the same rule run-check's waiters use).
    const checking = all(ctx.db, 'SELECT * FROM slots WHERE session_id = ?', turn.session_id).some((sl) => slotState(sl) === 'live');
    if (checking || Date.now() - last < STALL_MS) { turns.push(turn); continue; }
    run(ctx.db, "UPDATE queue SET state = 'stalled' WHERE id = ?", turn.id);
    event(ctx, 'queue stall', { pr: turn.pr, session: s?.name });
  }
  const waiting = all(ctx.db, "SELECT * FROM queue WHERE repo_id = ? AND state = 'waiting' ORDER BY entered_at, id", ctx.repo.id);
  for (const e of plan(ctx, mode, turns, waiting).give) {
    run(ctx.db, "UPDATE queue SET state = 'turn', turn_at = ?, beat_at = ? WHERE id = ?", t, t, e.id);
    event(ctx, 'queue turn', { pr: e.pr, mode });
    turns.push({ ...e, state: 'turn' });
  }
  return turns;
}

// Every PR number on the command line (--pr, --after) goes through here: a whole number above 0.
function prNumber(value, flag) {
  const pr = /^\d+$/.test(String(value ?? '')) ? Number(value) : NaN;
  if (!Number.isInteger(pr) || pr <= 0) throw new Exit(1, `Pass a PR number: ${flag} <n>, not ${value ?? 'nothing'}.`);
  return pr;
}
function prArg(opts) {
  if (Array.isArray(opts.pr)) throw new Exit(1, 'This command takes one --pr. Only `sstack queue done` takes several.');
  return prNumber(opts.pr, '--pr');
}
const prArgs = (opts) => [...new Set([opts.pr].flat().map((v) => prNumber(v, '--pr')))];

// The files a PR changes: its head branch's files since it left the default branch, from git, else
// GitHub's list when it is complete (gh stops at 100). Null when neither is known. Outside a transaction.
function prFiles(ctx, branchName, view) {
  if (branchName && branchTip(ctx.cwd, branchName)) return branchFiles(ctx.cwd, ctx.defRef, branchName);
  const list = view?.files;
  return Array.isArray(list) && list.length < 100 ? list.map((f) => f.path) : null;
}

// What a PR must sync before it merges: under batch, the files the default branch changed since the
// branch left it that the branch changes too, so a later PR always lands on top of an earlier one it
// overlaps. Under serial, every file the default branch changed since: a serial PR is never behind.
// `tip` is the commit to check: in `queue turn`, the head commit GitHub would merge.
function syncNeeded(ctx, tip) {
  const base = mergeBase(ctx.cwd, ctx.defRef, tip);
  if (!base) return ['(no merge base with the default branch)'];
  const moved = diffFiles(ctx.cwd, base, ctx.defRef);
  if (queueMode(ctx).mode === 'serial') return moved;
  const set = new Set(moved);
  return diffFiles(ctx.cwd, base, tip).filter((f) => set.has(f));
}



const turnList = (ctx) => turnRows(ctx).map((r) => `#${r.pr}`).join(', ') || 'nobody';

function waitsFor(blockers) {
  return blockers.map((b) => (b.after ? `waits for PR #${b.after} (--after)` : `after PR #${b.pr} (${b.files.slice(0, 3).join(', ')})`)).join('; ');
}

function position(ctx, entry) {
  if (entry.state === 'turn') return 'It is your turn.';
  const ahead = one(ctx.db, "SELECT COUNT(*) AS c FROM queue WHERE repo_id = ? AND state = 'waiting' AND (entered_at < ? OR (entered_at = ? AND id < ?))",
    ctx.repo.id, entry.entered_at, entry.entered_at, entry.id).c;
  return `Waiting. Turn: ${turnList(ctx).replace(/#/g, 'PR #')}. Ahead of you: ${ahead}.${entry.after_pr ? ` Waits for PR #${entry.after_pr}.` : ''}`;
}

// A queue entry belongs to the session that entered it. Another session asking about it, or entering
// the same PR, gets exit 3 naming the owner, and nothing changes.
function ownEntry(ctx, me, e) {
  if (!e || e.session_id === me.id) return;
  const s = sessionById(ctx, e.session_id);
  throw new Exit(3, `PR #${e.pr} is in the queue for session ${s?.name || 'unknown'} (thread ${s?.thread || 'none'}). Nothing changed. Check the PR number${me.role === 'hub' ? '' : ', or ask your lead'}.`);
}

// The branch row a PR's entry belongs to: the PR's head branch on GitHub, never a guess from the
// checkout. Inside a transaction. Exit 3 when another session owns the head.
function headBranch(ctx, me, head) {
  if (head === ctx.repo.default_branch) throw new Exit(4, `The PR's head is the default branch ${head}. Merge from a feature branch.`);
  let b = branchByName(ctx, head);
  if (!b) {
    run(ctx.db, "INSERT INTO branches(repo_id, session_id, branch, state, added_at) VALUES (?, ?, ?, 'open', ?)", ctx.repo.id, me.id, head, now());
    return branchByName(ctx, head);
  }
  if (b.session_id !== me.id) {
    const owner = sessionById(ctx, b.session_id);
    if (owner && owner.state !== 'done' && !owner.auto) {
      throw new Exit(3, `Branch ${head} belongs to session ${owner.name} (thread ${owner.thread || 'none'}). A PR enters the queue from the session that owns its head branch. Nothing changed.`);
    }
    handOver(ctx, b, me, b.worktree);
    b = branchById(ctx, b.id);
  }
  return b;
}

export function queueEnter(opts) {
  const ctx = context(opts);
  const me = requireCaller(ctx);
  const pr = prArg(opts);
  const after = opts.after === undefined ? null : prNumber(opts.after, '--after');
  const view = prView(ctx.cwd, pr);
  if (!view?.headRefName) throw new Exit(1, `Could not read PR #${pr}'s head branch from GitHub (gh). Nothing was changed. A queue entry takes its branch only from its PR.`);
  if (view.state !== 'OPEN') throw new Exit(4, `PR #${pr} is ${String(view.state).toLowerCase()} on GitHub. Only an open PR enters the queue${view.state === 'MERGED' ? `; run \`sstack queue done --pr ${pr}\`` : ''}.`);
  const files = prFiles(ctx, view.headRefName, view);
  queueMode(ctx);
  const entry = tx(ctx.db, () => {
    ownEntry(ctx, me, activeEntry(ctx, pr));
    const branch = headBranch(ctx, me, view.headRefName);
    mayWork(ctx, me, branch);
    const other = branch && one(ctx.db, `SELECT * FROM queue WHERE branch_id = ? AND pr != ? AND ${ACTIVE}`, branch.id, pr);
    if (other) throw new Exit(4, `Branch ${branch.branch} already carries PR #${other.pr} in the queue. GitHub allows one open PR per head branch: leave PR #${other.pr} first.`);
    if (branch) run(ctx.db, 'UPDATE branches SET pr = ? WHERE id = ?', pr, branch.id);
    if (!activeEntry(ctx, pr)) {
      run(ctx.db, "INSERT INTO queue(repo_id, pr, branch_id, session_id, after_pr, state, entered_at, files) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)",
        ctx.repo.id, pr, branch?.id, me.id, after, now(), files && JSON.stringify(files));
      event(ctx, 'queue enter', { pr, after, branch: branch?.branch ?? null });
    }
    advanceQueue(ctx);
    return activeEntry(ctx, pr);
  }, 'queue-enter');
  return { text: `PR #${pr} is in the queue. ${position(ctx, entry)}`, data: { pr, state: entry.state, mode: queueMode(ctx).mode } };
}

// The branch row a PR's fact on GitHub closes out: its head branch (else its entry's branch), and only
// while that row carries this PR or no PR. A row that now carries a newer PR from the same head is
// that PR's, and stays open.
function closeOutRow(ctx, pr, head, e) {
  const b = head ? branchByName(ctx, head)
    : (e && branchById(ctx, e.branch_id)) || one(ctx.db, 'SELECT * FROM branches WHERE repo_id = ? AND pr = ?', ctx.repo.id, pr);
  return b && (!b.pr || b.pr === pr) ? b : null;
}

// A turn holder's PR merged or closed outside `queue done`: whoever steps next sees it on GitHub and
// hands the turn on. Only that PR's own fact counts: its head branch on GitHub, else the entry's branch.
function checkTurnHolders(ctx) {
  for (const turn of turnRows(ctx)) {
    if (turn.checked_at && Date.now() - Date.parse(turn.checked_at) < 60000) continue;
    const pr = prView(ctx.cwd, turn.pr);
    tx(ctx.db, () => {
      run(ctx.db, 'UPDATE queue SET checked_at = ? WHERE id = ?', now(), turn.id);
      const fresh = one(ctx.db, 'SELECT * FROM queue WHERE id = ?', turn.id);
      if (!['MERGED', 'CLOSED'].includes(pr?.state) || fresh.state !== 'turn') return;
      const end = pr.state === 'MERGED' ? 'merged' : 'closed';
      const b = closeOutRow(ctx, turn.pr, pr.headRefName, fresh);
      if (b && b.state === 'open') endBranch(ctx, b, end, `PR #${turn.pr} ${end} outside the queue`, turn.pr);
      run(ctx.db, "UPDATE queue SET state = ?, ended_at = ? WHERE id = ? AND state = 'turn'", end === 'merged' ? 'merged' : 'left', now(), turn.id);
      advanceQueue(ctx);
    }, 'queue-handover');
  }
}

// Refreshes the files of live entries from git (outside a transaction), then writes them. A turn
// holder whose files now overlap another turn holder goes back to waiting.
function refreshFiles(ctx, rows) {
  const mode = queueMode(ctx).mode;
  const fresh = rows.map((e) => {
    const b = branchById(ctx, e.branch_id);
    if (!b || !branchTip(ctx.cwd, b.branch)) return { id: e.id, files: e.files };
    // Between gates a file list only grows: the local branch may lag the head the gate read from
    // GitHub, so its files add to the list and never replace it. Only turnGate sets it exactly.
    const known = e.files == null ? [] : JSON.parse(e.files);
    return { id: e.id, files: JSON.stringify([...new Set([...known, ...branchFiles(ctx.cwd, ctx.defRef, b.branch)])].sort()) };
  });
  tx(ctx.db, () => {
    for (const f of fresh) run(ctx.db, `UPDATE queue SET files = ? WHERE id = ? AND ${ACTIVE}`, f.files, f.id);
    // Two turn holders that now share a file: the one whose files changed in this refresh goes back
    // to waiting, else the later one, so a PR that already had its go-ahead keeps it.
    const grew = new Set(fresh.filter((f) => f.files !== rows.find((r) => r.id === f.id).files).map((f) => f.id));
    const turns = turnRows(ctx); // oldest first
    const out = new Set();
    for (let i = 0; i < turns.length; i++) {
      for (let j = i + 1; j < turns.length; j++) {
        const [a, b] = [turns[i], turns[j]];
        if (out.has(a.id) || out.has(b.id) || !shared(mode, a, b).length) continue;
        const loser = grew.has(b.id) || !grew.has(a.id) ? b : a;
        out.add(loser.id);
        run(ctx.db, "UPDATE queue SET state = 'waiting' WHERE id = ?", loser.id);
        event(ctx, 'queue overlap', { pr: loser.pr, with: (loser === a ? b : a).pr });
      }
    }
  }, 'queue-files');
}

// Files the entry under its PR's head branch from GitHub's answer, when it has no branch (the schema 2
// migration unbinds every old entry) or a different one. Quiet unless `strict` (the turn gate), which
// throws when the head belongs to another session or another live entry.
function bindHead(ctx, e, view, { strict = false } = {}) {
  const head = view?.headRefName;
  if (!head) return;
  tx(ctx.db, () => {
    const fresh = one(ctx.db, `SELECT * FROM queue WHERE id = ? AND ${ACTIVE}`, e.id);
    if (!fresh || branchById(ctx, fresh.branch_id)?.branch === head) return;
    let b;
    try { b = headBranch(ctx, sessionById(ctx, fresh.session_id), head); } catch (err) { if (err instanceof Exit && !strict) return; throw err; }
    const other = one(ctx.db, `SELECT pr FROM queue WHERE branch_id = ? AND id != ? AND ${ACTIVE}`, b.id, e.id);
    if (other) {
      if (strict) throw new Exit(4, `Branch ${head} already carries PR #${other.pr} in the queue. GitHub allows one open PR per head branch: leave PR #${other.pr} first.`);
      return;
    }
    if (fresh.branch_id) run(ctx.db, 'UPDATE branches SET pr = NULL WHERE id = ? AND pr = ?', fresh.branch_id, e.pr);
    run(ctx.db, 'UPDATE queue SET branch_id = ? WHERE id = ?', b.id, e.id);
    run(ctx.db, 'UPDATE branches SET pr = ? WHERE id = ?', e.pr, b.id);
  }, 'queue-bind');
}

// One step for this PR: hand on dead turns, find its head, refresh its files, take a free turn,
// report. Returns the entry.
function step(ctx, pr) {
  checkTurnHolders(ctx);
  const first = activeEntry(ctx, pr);
  if (first && !first.branch_id) bindHead(ctx, first, prView(ctx.cwd, pr));
  const own = activeEntry(ctx, pr);
  if (own) refreshFiles(ctx, [own]);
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
    if (e.state === 'turn') return { text: `PR #${pr}: it is your turn. Fetch, run \`sstack queue turn --pr ${pr}\` (it says whether to sync), run the merge checks, merge, then \`sstack queue done --pr ${pr}\`.`, data: { pr, turn: true } };
    if (!told) { process.stderr.write(`PR #${pr}: ${position(ctx, e)}\n`); told = true; }
    await sleep(pollMs());
  }
}

// The merge gate. Exit 0 only when this PR holds a turn, and the facts say it may merge: the head
// commit GitHub would merge, the default branch as origin has it now, the files that commit changes
// (no other turn holder changes them), and every change the default branch made to them since the
// head left it. Each fact comes from GitHub or origin at this moment, never from a local ref or a
// stored guess; a fact it cannot read is no go-ahead. Exit 4 says what to do; the PR keeps its turn.
function turnGate(ctx, e) {
  const pr = e.pr;
  const keep = 'You keep the turn.';
  const view = prView(ctx.cwd, pr);
  if (!view?.headRefName || !view.headRefOid) throw new Exit(1, `Could not read PR #${pr}'s head from GitHub (gh). ${keep} Run \`sstack queue turn --pr ${pr}\` again when gh answers.`, { pr, turn: true });
  if (view.state !== 'OPEN') throw new Exit(4, `PR #${pr} is ${String(view.state).toLowerCase()} on GitHub.${view.state === 'MERGED' ? ` Run \`sstack queue done --pr ${pr}\`.` : ''}`, { pr, turn: true });
  bindHead(ctx, e, view, { strict: true });
  const branch = view.headRefName;
  const tip = revParse(ctx.cwd, view.headRefOid);
  if (!tip) throw new Exit(4, `PR #${pr}'s head ${view.headRefOid.slice(0, 10)} is not in this repo. Run \`git fetch origin ${branch}\`, then \`sstack queue turn --pr ${pr}\` again. ${keep}`, { pr, turn: true });
  if (ctx.info.hasOrigin) {
    const def = ctx.repo.default_branch;
    const there = remoteTip(ctx.info, def);
    if (!there) throw new Exit(1, `Could not read ${def} on origin (git ls-remote). ${keep} Run \`sstack queue turn --pr ${pr}\` again.`, { pr, turn: true });
    if (there !== revParse(ctx.cwd, ctx.defRef)) throw new Exit(4, `${ctx.defRef} here is behind ${def} on origin. Run \`git fetch origin ${def}\`, then \`sstack queue turn --pr ${pr}\` again. ${keep}`, { pr, turn: true });
  }
  const base = mergeBase(ctx.cwd, ctx.defRef, tip);
  const files = base ? diffFiles(ctx.cwd, base, tip) : null;
  const mode = queueMode(ctx).mode;
  const clash = tx(ctx.db, () => {
    run(ctx.db, `UPDATE queue SET files = ?, beat_at = ? WHERE id = ? AND ${ACTIVE}`, files && JSON.stringify(files), now(), e.id);
    const me = one(ctx.db, 'SELECT * FROM queue WHERE id = ?', e.id);
    if (me.state !== 'turn') return { lost: true };
    const other = turnRows(ctx).find((o) => o.id !== me.id && shared(mode, o, me).length);
    if (!other) return null;
    run(ctx.db, "UPDATE queue SET state = 'waiting' WHERE id = ?", me.id);
    event(ctx, 'queue overlap', { pr, with: other.pr });
    advanceQueue(ctx);
    return { other: other.pr, files: shared(mode, other, me) };
  }, 'queue-gate');
  if (clash) {
    throw new Exit(3, clash.lost ? `PR #${pr} no longer holds a turn. Run \`sstack queue wait --pr ${pr}\`.`
      : `PR #${pr}'s head now changes ${clash.files.slice(0, 3).join(', ')}, which PR #${clash.other} also changes, and PR #${clash.other} holds a turn. PR #${pr} waits again. Run \`sstack queue wait --pr ${pr}\`.`, { pr, turn: false });
  }
  const stale = syncNeeded(ctx, tip);
  if (stale.length) {
    throw new Exit(4, `PR #${pr} holds a turn, but ${ctx.defRef} changed ${stale.slice(0, 5).join(', ')}${stale.length > 5 ? ` and ${stale.length - 5} more` : ''} since ${branch} left it. Sync ${branch} with ${ctx.defRef}, run the full check, push, then run \`sstack queue turn --pr ${pr}\` again. ${keep}`, { pr, turn: true, sync: stale });
  }
  return {
    text: `PR #${pr}: it is your turn. Merge exactly this head: \`gh pr merge ${pr} --match-head-commit ${tip}\`.`,
    data: { pr, turn: true, sha: tip },
  };
}

// Exit 0 only when the merge gate (turnGate) passes.
export function queueTurn(opts) {
  const ctx = context(opts);
  const me = requireCaller(ctx);
  const pr = prArg(opts);
  ownEntry(ctx, me, activeEntry(ctx, pr));
  const e = step(ctx, pr);
  if (!e) throw notQueued(pr);
  if (e.state === 'turn') return turnGate(ctx, e);
  const blockers = plan(ctx, queueMode(ctx).mode, turnRows(ctx), all(ctx.db, "SELECT * FROM queue WHERE repo_id = ? AND state = 'waiting' ORDER BY entered_at, id", ctx.repo.id)).why.get(e.id) || [];
  throw new Exit(3, `${blockers.length ? waitText(ctx, blockers) : `PR #${pr} waits. Turn: ${turnList(ctx)}.`} Run \`sstack queue wait --pr ${pr}\`.`, { pr, turn: turnRows(ctx).map((r) => r.pr) });
}

// What a waiting PR waits for, naming the first PR in its way and that PR's session.
function waitText(ctx, blockers) {
  const b = blockers[0];
  if (b.after) return `It waits for PR #${b.after} (--after).`;
  const e = activeEntry(ctx, b.pr);
  const s = sessionById(ctx, e?.session_id);
  const real = !b.files[0].startsWith('(');
  return `PR #${b.pr} ${e?.state === 'turn' ? 'has the turn' : 'is ahead of it'} (session ${s?.name || 'unknown'}, thread ${s?.thread || 'none'})${real ? ` and changes the same files: ${b.files.slice(0, 3).join(', ')}` : ''}.${blockers.length > 1 ? ` Also: ${waitsFor(blockers.slice(1))}.` : ''}`;
}

// The whole queue at once: the PRs that hold a turn and may merge now, the overlap pairs and the
// order they merge in, and what each waiting PR waits for.
export function queueBatch(opts) {
  const ctx = context(opts, { caller: false });
  const { mode, from } = queueMode(ctx);
  checkTurnHolders(ctx);
  refreshFiles(ctx, liveRows(ctx));
  tx(ctx.db, () => { advanceQueue(ctx); }, 'queue-batch');
  const rows = liveRows(ctx);
  const turns = rows.filter((r) => r.state === 'turn');
  const waiting = rows.filter((r) => r.state === 'waiting');
  const { why } = plan(ctx, mode, turns, waiting);
  const name = (r) => sessionById(ctx, r.session_id)?.name || 'unknown';
  const pairs = [];
  if (mode === 'batch') {
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const [a, b] = rows[i].state === 'turn' || rows[j].state !== 'turn' ? [rows[i], rows[j]] : [rows[j], rows[i]];
        const files = shared(mode, a, b);
        if (files.length) pairs.push({ first: a.pr, then: b.pr, files });
      }
    }
  }
  const lines = [`Merge queue: ${mode} (${from}).`];
  const syncFirst = new Map(turns.map((r) => {
    const tip = branchTip(ctx.cwd, branchById(ctx, r.branch_id)?.branch);
    return [r.id, tip ? syncNeeded(ctx, tip) : ['(head not here)']];
  }));
  const label = (r) => `#${r.pr} (${name(r)}${syncFirst.get(r.id).length ? `, sync first: ${syncFirst.get(r.id).slice(0, 3).join(', ')}` : ''})`;
  lines.push(turns.length ? `Hold a turn: ${turns.map(label).join(', ')}. Each merges once \`sstack queue turn\` exits 0.` : 'Hold a turn: nobody.');
  if (mode === 'serial') lines.push('Serial: one PR at a time, in the order they entered.');
  if (pairs.length) {
    lines.push('Overlaps (first merges first; the other syncs on it and runs its check again):');
    for (const p of pairs) lines.push(`  #${p.first} then #${p.then}  ${p.files.slice(0, 5).join(', ')}${p.files.length > 5 ? ` and ${p.files.length - 5} more` : ''}`);
  }
  if (waiting.length || rows.some((r) => r.state === 'stalled')) lines.push('Waiting:');
  for (const r of waiting) lines.push(`  #${r.pr} (${name(r)})  ${waitsFor(why.get(r.id) || []) || 'next step takes a turn'}`);
  for (const r of rows.filter((x) => x.state === 'stalled')) lines.push(`  #${r.pr} (${name(r)})  stalled: no sstack command for 45 min; its next queue command puts it back`);
  return {
    text: lines.join('\n'),
    data: {
      mode, from,
      ready: turns.map((r) => ({ pr: r.pr, session: name(r), syncFirst: syncFirst.get(r.id) })),
      pairs,
      waiting: rows.filter((r) => r.state !== 'turn').map((r) => ({ pr: r.pr, session: name(r), state: r.state, waitsFor: why.get(r.id) || [] })),
    },
  };
}

// After the merges: confirm each PR merged on GitHub, close out each PR's own head branch (release its
// claims, land its numbers), end each PR's own entry, hand turns on, and name the sessions whose open
// branches touch the merged files. All the PRs or none.
export function queueDone(opts) {
  const ctx = context(opts);
  requireCaller(ctx);
  const prs = prArgs(opts);
  const views = prs.map((pr) => [pr, prView(ctx.cwd, pr)]);
  const unknown = views.filter(([, v]) => !v).map(([pr]) => `#${pr}`);
  if (unknown.length) throw new Exit(1, `Could not read PR ${unknown.join(', ')} from GitHub (gh). Nothing was changed.`);
  const open = views.filter(([, v]) => v.state !== 'MERGED');
  if (open.length) {
    throw new Exit(4, `${open.map(([pr, v]) => `PR #${pr} is ${String(v.state).toLowerCase()}`).join('; ')} on GitHub, not merged. Nothing was changed. Merge it first, or run \`sstack queue leave --pr <n>\`.`);
  }
  queueMode(ctx);
  const merged = tx(ctx.db, () => {
    const out = [];
    for (const [pr, view] of views) {
      const e = activeEntry(ctx, pr);
      const b = closeOutRow(ctx, pr, view.headRefName, e);
      if (b && b.state === 'open') endBranch(ctx, b, 'merged', `PR #${pr} merged`, pr);
      if (e) run(ctx.db, "UPDATE queue SET state = 'merged', ended_at = ? WHERE id = ? AND state IN ('waiting','turn','stalled')", now(), e.id);
      event(ctx, 'queue done', { pr, branch: b?.branch });
      out.push({ pr, branch: b?.branch || view.headRefName || null });
    }
    advanceQueue(ctx);
    return out;
  }, 'queue-done');
  const files = new Set(views.flatMap(([, v]) => (v.files || []).map((f) => f.path)));
  const touched = openBranches(ctx)
    .map((b) => ({ b, hit: branchFiles(ctx.cwd, ctx.defRef, b.branch).filter((f) => files.has(f)) }))
    .filter((x) => x.hit.length)
    .map(({ b, hit }) => { const s = sessionById(ctx, b.session_id); return { session: s?.name, thread: s?.thread, branch: b.branch, files: hit }; });
  const next = turnRows(ctx).map((r) => r.pr);
  const lines = merged.map((m) => `PR #${m.pr} merged. Branch ${m.branch || 'unknown'} closed out.`);
  lines.push(`Turn now: ${next.length ? next.map((n) => `PR #${n}`).join(', ') : 'nobody'}.`);
  if (!next.length) lines.push(`No PR holds a turn, so the batch is closed. Run the full check on ${ctx.defRef} at its head; that check gates any deploy.`);
  lines.push(touched.length ? 'Sessions whose branches touch the merged files:' : 'No open branch touches the merged files.');
  for (const t of touched) lines.push(`  ${t.session}  thread ${t.thread || 'none'}  branch ${t.branch}  ${t.files.slice(0, 5).join(', ')}`);
  return { text: lines.join('\n'), data: { prs, merged, next, batchClosed: !next.length, touched } };
}

export function queueLeave(opts) {
  const ctx = context(opts);
  const me = requireCaller(ctx);
  const pr = prArg(opts);
  queueMode(ctx);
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
  queueMode(ctx);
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
