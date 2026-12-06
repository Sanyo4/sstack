// sstack check [--push]: the rule check run by the git pre-push hook and as a ship merge check.
import { readFileSync } from 'node:fs';
import { one, run, tx } from './db.mjs';
import { revParse, mergeBase, diffFiles, numbersAt, numbersAdded, areasForFile } from './git.mjs';
import { context, event, claimAreas, sessionByName, sessionById, branchByName, openBranches } from './context.mjs';
import { Exit, now, formatNumber } from './util.mjs';

const ZERO = /^0+$/;

// The branches to check: from the pre-push lines on stdin, else the current branch.
function targets(ctx) {
  if (ctx.opts.push && !process.stdin.isTTY) {
    let input = '';
    try { input = readFileSync(0, 'utf8'); } catch { input = ''; }
    const out = [];
    for (const line of input.split('\n')) {
      const [localRef, sha] = line.trim().split(/\s+/);
      if (!localRef?.startsWith('refs/heads/') || !sha || ZERO.test(sha)) continue;
      out.push({ branch: localRef.slice('refs/heads/'.length), sha });
    }
    if (input.trim()) return out;
  }
  if (!ctx.info.branch) return [];
  return [{ branch: ctx.info.branch, sha: revParse(ctx.cwd, 'HEAD') }];
}

// Known branch rule: a pushed branch belongs to a session. When none does, the caller's session
// takes it; with no caller, a session named after the branch is registered.
function ownerOf(ctx, branch) {
  return tx(ctx.db, () => {
    let b = branchByName(ctx, branch);
    if (!b) {
      // Only a caller named outright (flag, env, thread) takes a new branch; the current branch's owner does not.
      let s = ctx.caller?.via === 'branch' ? null : ctx.caller;
      if (!s) {
        s = sessionByName(ctx, branch);
        if (!s) {
          run(ctx.db, "INSERT INTO sessions(repo_id, name, thread, role, state, note, started_at, last_seen_at) VALUES (?, ?, ?, 'session', 'active', 'registered by the push check', ?, ?)",
            ctx.repo.id, branch, process.env.T3CODE_THREAD_ID || null, now(), now());
          s = sessionByName(ctx, branch);
        }
      }
      run(ctx.db, "INSERT INTO branches(repo_id, session_id, branch, worktree, state, added_at) VALUES (?, ?, ?, ?, 'open', ?)", ctx.repo.id, s.id, branch, ctx.info.top, now());
      event(ctx, 'check register', { branch, session: s.name });
      b = branchByName(ctx, branch);
    } else if (b.state !== 'open') {
      run(ctx.db, "UPDATE branches SET state = 'open', ended_at = NULL WHERE id = ?", b.id);
      b = branchByName(ctx, branch);
    }
    run(ctx.db, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', now(), b.session_id);
    return { b, s: sessionById(ctx, b.session_id) };
  }, 'check-register');
}

function checkBranch(ctx, { branch, sha }) {
  const res = { branch, problems: [], clashes: [], notes: [] };
  if (branch === ctx.repo.default_branch || !sha) return res;
  const { b, s } = ownerOf(ctx, branch);
  const base = mergeBase(ctx.cwd, ctx.defRef, sha);
  if (!base) { res.notes.push(`${branch}: no merge base with ${ctx.defRef}; nothing to check.`); return res; }
  const files = diffFiles(ctx.cwd, base, sha);
  const others = openBranches(ctx).filter((o) => o.id !== b.id)
    .map((o) => {
      const tip = revParse(ctx.cwd, `refs/heads/${o.branch}`) || revParse(ctx.cwd, `refs/remotes/origin/${o.branch}`);
      const obase = tip && mergeBase(ctx.cwd, ctx.defRef, tip);
      return { ...o, tip, base: obase };
    }).filter((o) => o.tip && o.base);

  // N1 and N2: numbers.
  for (const [kind, k] of Object.entries(ctx.data.numbers)) {
    const added = numbersAdded(ctx.cwd, base, sha, k);
    if (!added.size) continue;
    const onDefault = numbersAt(ctx.cwd, ctx.defRef, k);
    const otherAdds = others.map((o) => ({ o, nums: numbersAdded(ctx.cwd, o.base, o.tip, k) }));
    for (const [n, label] of added) {
      const shown = formatNumber(k.print, n);
      const row = one(ctx.db, 'SELECT * FROM numbers WHERE repo_id = ? AND kind = ? AND n = ?', ctx.repo.id, kind, n);
      const mine = row && row.source !== 'seen' && row.state !== 'void' && row.session_id === s.id;
      if (!row || row.source === 'seen') {
        res.problems.push(`N1 ${shown} (${label}) was never taken through sstack. Run \`sstack take ${kind}\` and rename it.`);
      } else if (row.state === 'void') {
        res.problems.push(`N1 ${shown} (${label}) is void. Run \`sstack take ${kind}\` and rename it.`);
      } else if (row.session_id !== s.id) {
        res.problems.push(`N1 ${shown} is not yours. The tool gave it to ${sessionById(ctx, row.session_id)?.name || 'another session'}. Run \`sstack take ${kind}\` and rename your ${label}.`);
      }
      if (onDefault.has(n) && onDefault.get(n) !== label) {
        res.problems.push(`N2 ${shown} is already on ${ctx.defRef} as ${onDefault.get(n)}. Run \`sstack take ${kind}\` and rename your ${label}.`);
      }
      for (const { o, nums } of otherAdds) {
        if (!nums.has(n) || nums.get(n) === label) continue;
        const other = `${shown} is also added by branch ${o.branch} (${sessionById(ctx, o.session_id)?.name}) as ${nums.get(n)}.`;
        // The holder in the ledger keeps the number; only the other branch has to rename.
        if (mine) res.notes.push(`N2 ${other} You hold it in the ledger, so that branch renames.`);
        else res.problems.push(`N2 ${other} The holder in the ledger keeps it.`);
      }
    }
  }

  // A1 and A2: areas.
  const touched = new Map();
  const loose = [];
  for (const f of files) {
    const hits = areasForFile(ctx.areas, f);
    if (!hits.length) loose.push(f);
    for (const a of hits) touched.set(a.name, a);
  }
  for (const a of touched.values()) {
    try {
      const { taken, notes } = claimAreas(ctx, s, [a], { branch: b, note: 'taken by the push check', command: 'check claim' });
      if (taken.length && a.mode === 'one') res.notes.push(`A1 ${a.name}: nobody held it, so ${s.name} holds it now.`);
      for (const n of notes) res.notes.push(`${a.mode === 'one' ? 'A1' : 'A2'} ${n}`);
    } catch (e) {
      if (!(e instanceof Exit) || e.code !== 3) throw e;
      res.clashes.push(`A1 ${e.message}`);
    }
  }

  // Overlap: files in no area that another open branch also changes.
  const overlap = [];
  for (const o of others) {
    const theirs = new Set(diffFiles(ctx.cwd, o.base, o.tip));
    for (const f of loose) if (theirs.has(f)) overlap.push(`${f} (also ${o.branch})`);
  }
  if (overlap.length) res.notes.push(`Overlap: files in no area that another open branch changes: ${overlap.slice(0, 10).join(', ')}`);
  return res;
}

export function check(opts) {
  const ctx = context(opts);
  const results = targets(ctx).map((t) => checkBranch(ctx, t));
  const lines = [];
  for (const r of results) {
    lines.push(...r.problems, ...r.clashes, ...r.notes);
  }
  const problems = results.flatMap((r) => r.problems);
  const clashes = results.flatMap((r) => r.clashes);
  const data = { branches: results };
  if (problems.length) throw new Exit(4, lines.join('\n'), data);
  if (clashes.length) throw new Exit(3, lines.join('\n'), data);
  lines.push(`sstack check passed for ${results.map((r) => r.branch).join(', ') || 'nothing'}.`);
  return { text: lines.join('\n'), data };
}

