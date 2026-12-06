// init, session start / pause / done.
import { resolve } from 'node:path';
import { openDb, one, run, tx } from './db.mjs';
import { repoInfo, findDefaultBranch, defaultRef, readRepoData, highestOnAnyRef } from './git.mjs';
import { context, requireCaller, sessionByName, sessionById, branchByName, event } from './context.mjs';
import { advanceQueue } from './cmd-queue.mjs';
import { Exit, now, formatNumber } from './util.mjs';

// Creates the state file if missing, adds this repo, and records the highest number
// of each kind on any ref as a floor, so `take` never goes backwards.
export function init(opts) {
  const db = openDb({ create: true });
  const info = repoInfo(resolve(opts.C || process.cwd()));
  const defaultBranch = findDefaultBranch(info.cwd, info.branch);
  const data = readRepoData(info, defaultRef(info.cwd, defaultBranch));
  const floors = Object.entries(data.numbers).map(([kind, k]) => ({ kind, k, top: highestOnAnyRef(info.cwd, k) }));
  const repo = tx(db, () => {
    run(db, 'INSERT OR IGNORE INTO repos(key, common_dir, default_branch, added_at) VALUES (?, ?, ?, ?)', info.key, info.commonDir, defaultBranch, now());
    run(db, 'UPDATE repos SET common_dir = ?, default_branch = ? WHERE key = ?', info.commonDir, defaultBranch, info.key);
    const r = one(db, 'SELECT * FROM repos WHERE key = ?', info.key);
    for (const f of floors) {
      if (!f.top) continue;
      run(db, "INSERT OR IGNORE INTO numbers(repo_id, kind, n, label, source, state, taken_at) VALUES (?, ?, ?, ?, 'seen', 'landed', ?)",
        r.id, f.kind, f.top.n, f.top.label, now());
    }
    run(db, "INSERT INTO events(at, repo_id, command, detail) VALUES (?, ?, 'init', ?)", now(), r.id, JSON.stringify({ floors: floors.map((f) => [f.kind, f.top?.n ?? null]) }));
    return r;
  }, 'init');
  const lines = [`State file ready. Repo ${info.key} (default branch ${defaultBranch}).`];
  if (data.missing) lines.push('No .sstack/shared.json yet: no numbers or areas. Copy templates/shared.json from S Stack to start.');
  for (const f of floors) {
    const max = one(db, 'SELECT MAX(n) AS m FROM numbers WHERE repo_id = ? AND kind = ?', repo.id, f.kind).m;
    lines.push(`  ${f.kind}: highest on any ref ${f.top ? formatNumber(f.k.print, f.top.n) : 'none'}, next ${formatNumber(f.k.print, (max ?? 0) + 1)}`);
  }
  return { text: lines.join('\n'), data: { repo: info.key, defaultBranch, floors: Object.fromEntries(floors.map((f) => [f.kind, f.top?.n ?? null])) } };
}

// Registers a session, or resumes one with that name, and adds the current branch.
export function sessionStart(opts, name) {
  if (!name) throw new Exit(1, 'Usage: sstack session start <name> [--thread T] [--lead L] [--runtime R] [--hub]');
  const ctx = context(opts, { caller: false });
  const { db } = ctx;
  const thread = opts.thread ?? process.env.T3CODE_THREAD_ID ?? null;
  const result = tx(db, () => {
    const t = now();
    let s = sessionByName(ctx, name);
    const resumed = !!s;
    if (s) {
      run(db, `UPDATE sessions SET thread = COALESCE(?, thread), lead_thread = COALESCE(?, lead_thread), runtime = COALESCE(?, runtime),
        role = CASE WHEN ? THEN 'hub' ELSE role END, state = 'active', last_seen_at = ?, ended_at = NULL WHERE id = ?`,
      thread, opts.lead, opts.runtime, !!opts.hub, t, s.id);
    } else {
      run(db, "INSERT INTO sessions(repo_id, name, thread, lead_thread, runtime, role, state, started_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)",
        ctx.repo.id, name, thread, opts.lead, opts.runtime, opts.hub ? 'hub' : 'session', t, t);
    }
    s = sessionByName(ctx, name);
    ctx.caller = s;
    let branch = null;
    const bname = ctx.info.branch;
    if (bname && bname !== ctx.repo.default_branch) {
      const b = branchByName(ctx, bname);
      if (!b) {
        run(db, "INSERT INTO branches(repo_id, session_id, branch, worktree, state, added_at) VALUES (?, ?, ?, ?, 'open', ?)", ctx.repo.id, s.id, bname, ctx.info.top, t);
      } else if (b.session_id !== s.id) {
        const owner = sessionById(ctx, b.session_id);
        // A session the push check made up (named after the branch) or a finished one hands the branch over.
        if (owner && owner.state !== 'done' && owner.name !== bname) {
          throw new Exit(3, `Branch ${bname} belongs to session ${owner.name} (thread ${owner.thread || 'none'}). Work on your own branch, or ask your lead.`);
        }
        run(db, "UPDATE branches SET session_id = ?, worktree = ?, state = 'open', ended_at = NULL WHERE id = ?", s.id, ctx.info.top, b.id);
        run(db, 'UPDATE claims SET session_id = ? WHERE branch_id = ? AND released_at IS NULL', s.id, b.id);
        run(db, "UPDATE numbers SET session_id = ? WHERE repo_id = ? AND branch = ? AND state = 'held'", s.id, ctx.repo.id, bname);
      } else {
        run(db, "UPDATE branches SET worktree = ?, state = 'open', ended_at = NULL WHERE id = ?", ctx.info.top, b.id);
      }
      branch = bname;
    }
    event(ctx, 'session start', { name, thread, hub: !!opts.hub, branch });
    return { resumed, branch, session: s };
  }, 'session-start');
  const s = result.session;
  return {
    text: `Session ${name} ${result.resumed ? 'resumed' : 'started'}${s.role === 'hub' ? ' as hub' : ''}. Branch ${result.branch || 'none'}. Thread ${s.thread || 'none'}.`,
    data: { name, resumed: result.resumed, role: s.role, branch: result.branch, thread: s.thread },
  };
}

export function sessionPause(opts) {
  const ctx = context(opts);
  const s = requireCaller(ctx);
  tx(ctx.db, () => {
    run(ctx.db, "UPDATE sessions SET state = 'paused', note = COALESCE(?, note) WHERE id = ?", opts.note, s.id);
    event(ctx, 'session pause', { note: opts.note });
  }, 'session-pause');
  return { text: `Session ${s.name} paused. Its claims stand.`, data: { name: s.name, state: 'paused' } };
}

// Releases the session's claims, leaves the queue, and voids its unused numbers.
export function sessionDone(opts) {
  const ctx = context(opts);
  const s = requireCaller(ctx);
  const counts = tx(ctx.db, () => {
    const t = now();
    const claims = run(ctx.db, "UPDATE claims SET released_at = ?, release_reason = 'session done' WHERE session_id = ? AND released_at IS NULL", t, s.id).changes;
    const queue = run(ctx.db, "UPDATE queue SET state = 'left', ended_at = ? WHERE session_id = ? AND state IN ('waiting','turn','stalled')", t, s.id).changes;
    const numbers = run(ctx.db, "UPDATE numbers SET state = 'void' WHERE session_id = ? AND state = 'held'", s.id).changes;
    run(ctx.db, "UPDATE sessions SET state = 'done', ended_at = ? WHERE id = ?", t, s.id);
    advanceQueue(ctx);
    event(ctx, 'session done', { claims, queue, numbers });
    return { claims: Number(claims), queue: Number(queue), numbers: Number(numbers) };
  }, 'session-done');
  return {
    text: `Session ${s.name} done. Released ${counts.claims} claims, left ${counts.queue} queue places, voided ${counts.numbers} unused numbers.`,
    data: { name: s.name, ...counts },
  };
}

