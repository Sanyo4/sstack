// sstack check [--push]: the rule check run by the git pre-push hook and as a ship merge check.
import { readFileSync } from 'node:fs';
import { one, run, tx } from './db.mjs';
import { revParse, branchTip, mergeBase, diffFiles, numbersAt, numbersAtEach, numbersAdded, minus, carries, areasForFile, mergePreview, placePath } from './git.mjs';
import {
  context, event, claimAreas, clashText, attachBranch, whyNotWork, sessionByName, sessionById, branchByName, openBranches, roleOwner, adoptBranch, claimBranch,
} from './context.mjs';
import { Exit, now, formatNumber } from './util.mjs';

const ZERO = /^0+$/;

// The branches to check: from the pre-push lines on stdin, else the current branch.
// A pre-push line is `<local ref> <local sha> <remote ref> <remote sha>`. The branch is the one
// being written on the remote, whatever the local side is (HEAD, another name, a sha).
// Skipped: deletes (local sha all zeros) and refs that are not branches (tags).
function targets(ctx) {
  if (ctx.opts.push && !process.stdin.isTTY) {
    let input = '';
    try { input = readFileSync(0, 'utf8'); } catch { input = ''; }
    const out = [];
    for (const line of input.split('\n')) {
      const [, sha, remoteRef] = line.trim().split(/\s+/);
      if (!remoteRef?.startsWith('refs/heads/') || !sha || ZERO.test(sha)) continue;
      out.push({ branch: remoteRef.slice('refs/heads/'.length), sha });
    }
    if (input.trim()) return out;
  }
  if (!ctx.info.branch) return [];
  return [{ branch: ctx.info.branch, sha: revParse(ctx.cwd, 'HEAD') }];
}

// Known branch rule: a pushed branch belongs to a session. When none does, the caller's session
// takes it; with no caller, the session whose branch it is built on (a role's branch, roleOwner);
// else a session named after the branch is registered. A branch the push check gave a made-up session
// moves to the session it is built on. A branch that is gone and pushed again opens again.
// Returns { b, s, why }: `why` is set when the work rule (whyNotWork) says no; then nothing is
// registered for a done session and nothing is claimed.
function ownerOf(ctx, branch, sha) {
  // Only a caller named outright (flag, env, thread) takes a new branch; the current branch's owner does not.
  const named = ['branch', 'stack'].includes(ctx.caller?.via) ? null : ctx.caller;
  const found = named ? null : roleOwner(ctx, branch, sha); // git, read outside the transaction
  return tx(ctx.db, () => {
    let b = branchByName(ctx, branch);
    let adopted = null;
    if (found && !whyNotWork(ctx, found.session, null) && (!b || b.session_id !== found.session.id)) {
      const got = adoptBranch(ctx, branch, found, ctx.info.top);
      if (got) { b = got; adopted = found; }
    }
    if (!b) {
      let s = named;
      if (!s) {
        s = sessionByName(ctx, branch);
        if (!s) {
          run(ctx.db, "INSERT INTO sessions(repo_id, name, thread, role, state, note, auto, started_at, last_seen_at) VALUES (?, ?, ?, 'session', 'active', 'registered by the push check', 1, ?, ?)",
            ctx.repo.id, branch, process.env.T3CODE_THREAD_ID || null, now(), now());
          s = sessionByName(ctx, branch);
        }
      }
      const why = whyNotWork(ctx, s, null);
      if (why) return { s, why };
      run(ctx.db, "INSERT INTO branches(repo_id, session_id, branch, worktree, state, added_at) VALUES (?, ?, ?, ?, 'open', ?)", ctx.repo.id, s.id, branch, ctx.info.top, now());
      event(ctx, 'check register', { branch, session: s.name });
      b = branchByName(ctx, branch);
      attachBranch(ctx, s, b);
    }
    const s = sessionById(ctx, b.session_id);
    if (b.state === 'gone' && s.state !== 'done') {
      run(ctx.db, "UPDATE branches SET state = 'open', ended_at = NULL WHERE id = ?", b.id);
      b = branchByName(ctx, branch);
      attachBranch(ctx, s, b);
    }
    const why = whyNotWork(ctx, s, b);
    if (!why) run(ctx.db, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', now(), s.id);
    const note = adopted && `R1 ${branch} is built on ${adopted.from}, so it is ${s.name}'s: a role's branch. If you are a session of your own, run \`sstack session start <name>\` on a branch of your own.`;
    return { b, s, why, note };
  }, 'check-register');
}

// Runs a read of the numbers. Exit 1 lets a push through, so a read that fails must not end the check:
// it gives what `failed` makes of the reason, and the rest is still checked.
function orElse(read, failed) {
  try { return read(); } catch (e) {
    if (!(e instanceof Exit)) throw e;
    return failed(e.message);
  }
}

// The numbers each of `others` adds. All in one read; when that fails, one by one, so a branch git
// cannot read becomes a note and hides no other.
function addsOf(ctx, res, others, kind, k) {
  const read = (list) => {
    const there = numbersAtEach(ctx.cwd, list.flatMap((o) => [o.base, o.tip]), k);
    return list.map((o) => ({ o, nums: numbersAdded(there.get(o.base), there.get(o.tip)) }));
  };
  return orElse(() => read(others), () => others.flatMap((o) => orElse(() => read([o]), (why) => {
    res.notes.push(`N2 no ${kind} was compared with branch ${o.branch} (${sessionById(ctx, o.session_id)?.name}): ${why}`);
    return [];
  })));
}

// Checks one pushed branch: the work rule, N1, N2, and which areas it touches. Claims nothing;
// check() claims for every pushed branch at once.
function checkBranch(ctx, { branch, sha }) {
  const res = { branch, problems: [], clashes: [], notes: [] };
  if (branch === ctx.repo.default_branch || !sha) return res;
  const { b, s, why, note } = ownerOf(ctx, branch, sha);
  if (why) { res.problems.push(`${branch}: ${why}`); return res; }
  if (note) res.notes.push(note);
  const base = mergeBase(ctx.cwd, ctx.defRef, sha);
  if (!base) { res.notes.push(`${branch}: no merge base with ${ctx.defRef}; nothing to check.`); return res; }
  const files = diffFiles(ctx.cwd, base, sha);
  const others = openBranches(ctx).filter((o) => o.id !== b.id)
    .map((o) => {
      const tip = branchTip(ctx.cwd, o.branch);
      const obase = tip && mergeBase(ctx.cwd, ctx.defRef, tip);
      return { ...o, tip, base: obase };
    }).filter((o) => o.tip && o.base);

  // N1 and N2: numbers, counted per kind (files or lines). A number is added when it occurs more
  // often here than where the branch left the default branch.
  for (const [kind, k] of Object.entries(ctx.data.numbers)) orElse(() => {
    const here = numbersAtEach(ctx.cwd, [base, sha, ctx.defRef], k);
    const atTip = here.get(sha);
    const onDefault = here.get(ctx.defRef);
    const added = numbersAdded(here.get(base), atTip);
    if (!added.size) return;
    const otherAdds = addsOf(ctx, res, others, kind, k);
    // A number already landed on the default branch (say a squash merge of the branch this one is built
    // on) that this branch only carries: merging adds no copy of it. The merged tree counts both sides of
    // a conflict hunk, so the same line in another place counts twice. For file kinds, the same name with
    // other content is one file in the merged tree, so a conflict on that file also means not landed.
    const count = (m, n) => m?.get(n)?.length ?? 0;
    const preview = mergePreview(ctx.info.top, ctx.defRef, sha);
    const merged = preview && numbersAt(ctx.cwd, preview.tree, k);
    const clashesMain = (n) => !!k.dir && !!preview
      && (atTip.get(n) || []).some((l) => preview.conflicts.has(placePath(k, l)) && (onDefault.get(n) || []).includes(l));
    const landedHere = (n) => !!preview && count(merged, n) <= count(onDefault, n) && !clashesMain(n);
    // This branch's copy of n conflicts with the default branch's copy of n: a same-named file with
    // other content, or a line kind whose file conflicts and whose line for n differs from the one there.
    const differsFromMain = (n) => clashesMain(n) || (!k.dir && !!preview && preview.conflicts.has(placePath(k))
      && count(onDefault, n) > 0 && minus(atTip.get(n), onDefault.get(n)).length > 0);
    const carried = (n, from) => carries(ctx.cwd, ctx.defRef, k, n, sha, from);
    for (const [n, labels] of added) {
      if (landedHere(n)) continue; // the ledger may still name the merged branch
      const shown = formatNumber(k.print, n);
      const label = labels.join(', ');
      const take = `Run \`sstack take ${kind}\` and rename`;
      let row = one(ctx.db, 'SELECT * FROM numbers WHERE repo_id = ? AND kind = ? AND n = ?', ctx.repo.id, kind, n);
      // A number this session holds with no branch yet belongs to the first of its branches that uses it.
      if (row && row.source !== 'seen' && row.state === 'held' && row.session_id === s.id && !row.branch) {
        tx(ctx.db, () => run(ctx.db, 'UPDATE numbers SET branch = ? WHERE repo_id = ? AND kind = ? AND n = ? AND branch IS NULL', branch, ctx.repo.id, kind, n), 'check-attach');
        row = one(ctx.db, 'SELECT * FROM numbers WHERE repo_id = ? AND kind = ? AND n = ?', ctx.repo.id, kind, n);
      }
      const given = row && row.source !== 'seen' && row.state !== 'void';
      // The ledger row names one session and one branch. That branch keeps the number, and so does
      // any branch built on the commit of that branch that adds it (a stacked branch, any session).
      const mine = given && row.session_id === s.id && row.branch === branch;
      const fromHolder = given && !mine && row.branch && carried(n, row.branch);
      if (!row || row.source === 'seen') {
        res.problems.push(`N1 ${shown} (${label}) was never taken through sstack. ${take} it.`);
      } else if (row.state === 'void') {
        res.problems.push(`N1 ${shown} (${label}) is void. ${take} it.`);
      } else if (fromHolder) {
        res.notes.push(`N1 ${shown} comes from branch ${row.branch} (${sessionById(ctx, row.session_id)?.name}), which ${branch} is built on.`);
      } else if (row.session_id !== s.id) {
        res.problems.push(`N1 ${shown} is not yours. The tool gave it to ${sessionById(ctx, row.session_id)?.name || 'another session'}. ${take} your ${label}.`
          + (differsFromMain(n) ? ` If this branch is built on the branch that landed ${shown}, rebase onto ${ctx.defRef} instead: ${label} differs from the copy there.` : ''));
      } else if (!mine) {
        res.problems.push(`N1 ${shown} is held by ${s.name} for branch ${row.branch}, not ${branch}. ${take} your ${label}.`);
      }
      const theirs = minus(onDefault.get(n), atTip.get(n));
      if (theirs.length) {
        res.problems.push(`N2 ${shown} is already on ${ctx.defRef} as ${theirs.join(', ')}. ${take} your ${label}.`);
      }
      const places = atTip.get(n) || [];
      if (places.length > 1) {
        res.problems.push(`N2 ${shown} is used ${places.length} times on ${branch}: ${places.join(', ')}. One number, one name: ${take} the extra ones.`);
      }
      for (const { o, nums } of otherAdds) {
        if (!nums.has(n) || carried(n, o.branch)) continue; // one add in both histories: a stacked branch
        const text = `${shown} is also added by branch ${o.branch} (${sessionById(ctx, o.session_id)?.name}) as ${nums.get(n).join(', ')}.`;
        // The holder in the ledger keeps the number; only the other branch has to rename.
        if (mine) res.notes.push(`N2 ${text} You hold it in the ledger for this branch, so that branch renames.`);
        else if (fromHolder) res.notes.push(`N2 ${text} This branch carries the ledger holder's add, so that branch renames.`);
        else res.problems.push(`N2 ${text} The holder in the ledger keeps it.`);
      }
    }
  }, (why) => res.problems.push(`N1 the ${kind} numbers of ${branch} cannot be checked: ${why}`));

  // A1 and A2: the areas the branch touches, claimed by check() for all pushed branches at once.
  const touched = new Map();
  const loose = [];
  for (const f of files) {
    const hits = areasForFile(ctx.areas, f);
    if (!hits.length) loose.push(f);
    for (const a of hits) touched.set(a.name, a);
  }
  if (touched.size) res.claim = { session: s, areas: [...touched.values()], branch: claimBranch(ctx, b), note: 'taken by the push check' };

  // Overlap: files in no area that another open branch also changes.
  const overlap = [];
  for (const o of others) {
    const theirs = new Set(diffFiles(ctx.cwd, o.base, o.tip));
    for (const f of loose) if (theirs.has(f)) overlap.push(`${f} (also ${o.branch})`);
  }
  if (overlap.length) res.notes.push(`Overlap: files in no area that another open branch changes: ${overlap.slice(0, 10).join(', ')}`);
  return res;
}

// Every pushed branch is checked first. Then the areas of all of them are claimed in one
// all-or-none claim, only when no branch has a problem and no area clashes; otherwise the claim
// runs dry, to name any holder, and takes nothing.
function claimAll(ctx, results) {
  const asks = results.filter((r) => r.claim);
  if (!asks.length) return;
  const dryRun = results.some((r) => r.problems.length);
  const out = claimAreas(ctx, asks.map((r) => r.claim), { command: 'check claim', dryRun });
  const clashed = out.some((o) => o.clashes.length);
  asks.forEach((r, i) => {
    const { taken, clashes, notes } = out[i];
    const mode = (name) => r.claim.areas.find((a) => a.name === name)?.mode;
    r.clashes.push(...clashes.map((c) => `A1 ${clashText(ctx, c, r.claim.session)}`));
    for (const name of taken) if (mode(name) === 'one') r.notes.push(`A1 ${name}: nobody held it, so ${r.claim.session.name} holds it now.`);
    for (const n of notes) r.notes.push(`${mode(n.split(':')[0]) === 'many' ? 'A2' : 'A1'} ${n}`);
    if (dryRun || clashed) {
      r.notes.push(`Areas: nothing was claimed for ${r.branch} (${r.claim.areas.map((a) => a.name).join(', ')}). ${dryRun ? 'Fix the number problems above' : 'Settle the clash above'}, then push again.`);
    }
    delete r.claim;
  });
}

export function check(opts) {
  const ctx = context(opts);
  const results = targets(ctx).map((t) => checkBranch(ctx, t));
  claimAll(ctx, results);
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

