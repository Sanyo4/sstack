// status, catchup. Read only, except that status first checks open branches against facts
// (merged, closed, gone) and releases what is finished, as design section 7 says.
import { all } from './db.mjs';
import { git, revParse, mergeBase, branchFiles, areasForFile } from './git.mjs';
import { context, resolveCaller, askGitHub, factCheck, sessionById, branchById, openBranches } from './context.mjs';
import { gitFloor } from './cmd-numbers.mjs';
import { Exit, ago, shortTime, table, formatNumber } from './util.mjs';

// `status` answers "is the hub on" for anyone, so a caller name it does not know is no caller, not an error.
export function status(opts) {
  const ctx = context(opts, { caller: false });
  try { ctx.caller = ctx.repo ? resolveCaller(ctx) : null; } catch { ctx.caller = null; }
  const md = !!opts.md;
  const released = [];
  const open = openBranches(ctx);
  const asked = askGitHub(ctx, open);
  for (const b of open) {
    const why = factCheck(ctx, b, asked);
    if (why) released.push(`${b.branch}: ${why}`);
  }
  const sessions = all(ctx.db, "SELECT * FROM sessions WHERE repo_id = ? AND state != 'done' ORDER BY id", ctx.repo.id);
  const branches = openBranches(ctx);
  const claims = all(ctx.db, 'SELECT * FROM claims WHERE repo_id = ? AND released_at IS NULL ORDER BY area, id', ctx.repo.id);
  const queue = all(ctx.db, "SELECT * FROM queue WHERE repo_id = ? AND state IN ('waiting','turn','stalled') ORDER BY entered_at, id", ctx.repo.id);
  const slots = all(ctx.db, 'SELECT * FROM slots ORDER BY slot');
  const waiters = all(ctx.db, 'SELECT * FROM slot_waiters ORDER BY id');
  const numbers = all(ctx.db, "SELECT * FROM numbers WHERE repo_id = ? AND state = 'held' ORDER BY kind, n", ctx.repo.id);

  // Real overlaps: files two open branches both change.
  const files = new Map(branches.map((b) => [b.branch, branchFiles(ctx.cwd, ctx.defRef, b.branch)]));
  const byFile = new Map();
  for (const [br, fs] of files) for (const f of fs) byFile.set(f, [...(byFile.get(f) || []), br]);
  const overlaps = [...byFile].filter(([, bs]) => bs.length > 1)
    .map(([f, bs]) => ({ file: f, area: areasForFile(ctx.areas, f).map((a) => a.name).join(',') || '(none)', branches: bs.join(', ') }));

  const h = (t) => (md ? `\n### ${t}` : `\n${t}`);
  const lines = [md ? `## sstack status: ${ctx.repo.key}` : `sstack status: ${ctx.repo.key}`];
  if (released.length) { lines.push(h('Released now (facts)')); lines.push(...released.map((r) => `  ${r}`)); }
  lines.push(h('Sessions'), ...table(sessions.map((s) => ({ name: s.name, role: s.role, state: s.state, thread: s.thread || '', lead: s.lead_thread || '', seen: ago(s.last_seen_at) })), ['name', 'role', 'state', 'thread', 'lead', 'seen'], md));
  lines.push(h('Branches'), ...table(branches.map((b) => ({ branch: b.branch, session: sessionById(ctx, b.session_id)?.name, pr: b.pr ? `#${b.pr}` : '', files: files.get(b.branch)?.length ?? 0 })), ['branch', 'session', 'pr', 'files'], md));
  lines.push(h('Claims'), ...table(claims.map((c) => ({ area: c.area, mode: c.mode, session: sessionById(ctx, c.session_id)?.name, branch: branchById(ctx, c.branch_id)?.branch || '', since: shortTime(c.taken_at), granted: c.granted_by ? `by ${sessionById(ctx, c.granted_by)?.name}` : '', note: c.note || '' })), ['area', 'mode', 'session', 'branch', 'since', 'granted', 'note'], md));
  lines.push(h('Overlaps'), ...table(overlaps, ['file', 'area', 'branches'], md));
  lines.push(h('Queue'), ...table(queue.map((q) => ({ pr: `#${q.pr}`, state: q.state, session: sessionById(ctx, q.session_id)?.name, after: q.after_pr ? `#${q.after_pr}` : '', entered: shortTime(q.entered_at) })), ['pr', 'state', 'session', 'after', 'entered'], md));
  lines.push(h('Check slots'), ...table(slots.map((s) => ({ slot: s.slot, pid: s.pid, pgid: s.pgid ?? '', session: sessionById(ctx, s.session_id)?.name || '', cwd: s.cwd, since: shortTime(s.started_at), deadline: shortTime(s.deadline_at) })), ['slot', 'pid', 'pgid', 'session', 'cwd', 'since', 'deadline'], md));
  if (waiters.length) lines.push(`  waiting: ${waiters.length}`);
  lines.push(h('Numbers held'), ...table(numbers.map((n) => ({ kind: n.kind, n: formatNumber(ctx.data.numbers[n.kind]?.print, n.n), session: sessionById(ctx, n.session_id)?.name || '', branch: n.branch || '', source: n.source })), ['kind', 'n', 'session', 'branch', 'source'], md));
  for (const kind of Object.keys(ctx.data.numbers)) {
    const max = all(ctx.db, 'SELECT MAX(n) AS m FROM numbers WHERE repo_id = ? AND kind = ?', ctx.repo.id, kind)[0].m;
    let next;
    // A session reads a failed status as "the hub is off", so a read that fails costs only this line.
    try { next = formatNumber(ctx.data.numbers[kind].print, Math.max(max ?? 0, gitFloor(ctx, ctx.data.numbers[kind])) + 1); }
    catch (e) { if (!(e instanceof Exit)) throw e; next = `not known. ${e.message}`; }
    lines.push(`  next ${kind}: ${next}`);
  }
  return { text: lines.join('\n'), data: { repo: ctx.repo.key, released, sessions, branches, claims, overlaps, queue, slots, waiters, numbers } };
}

// Every PR merged since this branch left the default branch that touched this branch's files or areas.
export function catchup(opts) {
  const ctx = context(opts);
  const branch = ctx.info.branch;
  if (!branch || branch === ctx.repo.default_branch) throw new Exit(1, 'catchup runs on a feature branch.');
  const head = revParse(ctx.cwd, 'HEAD');
  const base = mergeBase(ctx.cwd, ctx.defRef, head);
  if (!base) throw new Exit(1, `No merge base with ${ctx.defRef}.`);
  const mine = new Set(branchFiles(ctx.cwd, ctx.defRef, branch));
  const caller = ctx.caller;
  const myAreas = new Set(caller ? all(ctx.db, 'SELECT area FROM claims WHERE repo_id = ? AND session_id = ? AND released_at IS NULL', ctx.repo.id, caller.id).map((r) => r.area) : []);
  for (const f of mine) for (const a of areasForFile(ctx.areas, f)) myAreas.add(a.name);
  const commits = (git(ctx.cwd, ['log', '--first-parent', '--format=%H%x09%s', `${base}..${ctx.defRef}`], { allowFail: true }) || '').split('\n').filter(Boolean);
  const hits = [];
  for (const c of commits) {
    const [sha, subject] = c.split('\t');
    const changed = (git(ctx.cwd, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--first-parent', sha], { allowFail: true }) || '').split('\n').filter(Boolean);
    const files = changed.filter((f) => mine.has(f));
    const areas = [...new Set(changed.flatMap((f) => areasForFile(ctx.areas, f).map((a) => a.name)))].filter((a) => myAreas.has(a));
    if (!files.length && !areas.length) continue;
    const pr = subject.match(/#(\d+)/)?.[1] || null;
    hits.push({ sha: sha.slice(0, 10), pr: pr ? Number(pr) : null, subject, files, areas });
  }
  const lines = [hits.length ? `Merged since ${branch} left ${ctx.defRef}, touching its files or areas:` : `Nothing merged since ${branch} left ${ctx.defRef} touches its files or areas.`];
  for (const h of hits) lines.push(`  ${h.pr ? `#${h.pr}` : h.sha}  ${h.subject}${h.files.length ? `\n    files: ${h.files.slice(0, 8).join(', ')}` : ''}${h.areas.length ? `\n    areas: ${h.areas.join(', ')}` : ''}`);
  return { text: lines.join('\n'), data: { branch, merged: hits } };
}

