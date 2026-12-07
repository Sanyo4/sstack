// claim, release, grant, who.
import { relative, resolve } from 'node:path';
import { all, run, tx } from './db.mjs';
import { branchFiles } from './git.mjs';
import {
  context, requireCaller, hubOnly, event, branchFor, claimBranch, mayWork, resolveAreas, claimAreas, activeClaims, clashText,
  sessionByName, sessionById, branchById, openBranches,
} from './context.mjs';
import { Exit, now, shortTime } from './util.mjs';

export function claim(opts, args) {
  if (!args.length) throw new Exit(1, 'Usage: sstack claim <area or path>... [--note "..."]');
  const ctx = context(opts);
  const me = requireCaller(ctx, { role: true });
  const areas = resolveAreas(ctx, args);
  const branch = claimBranch(ctx, branchFor(ctx, me));
  const [{ taken, clashes, notes }] = claimAreas(ctx, [{ session: me, areas, branch, note: opts.note }]);
  if (clashes.length) {
    throw new Exit(3, clashes.map((c) => clashText(ctx, c, me)).join('\n\n'), {
      clashes: clashes.map((c) => ({ area: c.area, holder: sessionById(ctx, c.session_id)?.name })), notes,
    });
  }
  const held = areas.map((a) => a.name);
  return {
    text: [`${me.name} holds ${held.join(', ')}.${taken.length < held.length ? ` (already held: ${held.filter((a) => !taken.includes(a)).join(', ')})` : ''}`, ...notes].join('\n'),
    data: { session: me.name, held, taken, notes },
  };
}

// The caller's own claims, or with --session X --reason R (hub only) another session's.
export function release(opts, args) {
  const ctx = context(opts);
  const me = requireCaller(ctx, { what: 'release' });
  let target = me;
  // With --reason, --session names the target; the caller comes from --as, SSTACK_SESSION, the thread or the branch.
  if (opts.reason !== undefined) {
    if (!opts.session || !opts.reason) throw new Exit(1, 'Usage: sstack release <area>... --session <name> --reason "<why>"');
    target = sessionByName(ctx, opts.session);
    if (!target) throw new Exit(1, `No session named ${opts.session}.`);
    if (target.id !== me.id) {
      hubOnly(ctx, 'release --session', target);
    }
  }
  if (!opts.all && !args.length) throw new Exit(1, 'Usage: sstack release <area>... | --all');
  const names = opts.all ? null : resolveAreas(ctx, args).map((a) => a.name);
  const released = tx(ctx.db, () => {
    const rows = all(ctx.db, 'SELECT * FROM claims WHERE repo_id = ? AND session_id = ? AND released_at IS NULL', ctx.repo.id, target.id)
      .filter((c) => !names || names.includes(c.area));
    const reason = target.id === me.id ? 'released' : `released by ${me.name}: ${opts.reason}`;
    for (const c of rows) run(ctx.db, 'UPDATE claims SET released_at = ?, release_reason = ? WHERE id = ?', now(), reason, c.id);
    if (rows.length) event(ctx, 'release', { session: target.name, areas: rows.map((c) => c.area), reason });
    return rows.map((c) => c.area);
  }, 'release');
  return {
    text: released.length ? `Released ${released.join(', ')} from ${target.name}.` : `${target.name} held none of those.`,
    data: { session: target.name, released },
  };
}

// Hub only. Lets a second session hold a `one` area. The note says who merges first.
export function grant(opts, args) {
  const ctx = context(opts);
  if (args.length !== 1 || !opts.to) throw new Exit(1, 'Usage: sstack grant <area> --to <session> --note "<who merges first>"');
  const target = sessionByName(ctx, opts.to);
  if (!target) throw new Exit(1, `No session named ${opts.to}.`);
  hubOnly(ctx, 'grant', target);
  if (!opts.note) throw new Exit(1, 'grant needs --note saying who merges first.');
  const [area] = resolveAreas(ctx, args);
  if (area.mode !== 'one') throw new Exit(1, `${area.name} is a many area. Anyone may edit it; no grant is needed.`);
  const me = ctx.caller;
  const branch = branchFor(ctx, target);
  const added = tx(ctx.db, () => {
    mayWork(ctx, target, branch);
    if (activeClaims(ctx, area.name).some((c) => c.session_id === target.id)) return false;
    run(ctx.db, "INSERT INTO claims(repo_id, area, mode, branch_id, session_id, granted_by, note, taken_at) VALUES (?, ?, 'one', ?, ?, ?, ?, ?)",
      ctx.repo.id, area.name, branch?.id, target.id, me.id, opts.note, now());
    event(ctx, 'grant', { area: area.name, to: target.name, note: opts.note });
    return true;
  }, 'grant');
  return {
    text: added ? `${target.name} may now hold ${area.name} too. Order: ${opts.note}` : `${target.name} already holds ${area.name}.`,
    data: { area: area.name, to: target.name, added },
  };
}

// Read only. Holders, and every open branch whose diff touches it.
export function who(opts, args) {
  if (args.length !== 1) throw new Exit(1, 'Usage: sstack who <path or area>');
  const ctx = context(opts);
  const arg = args[0];
  const area = ctx.areas.find((a) => a.name === arg);
  const rel = relative(ctx.info.top, resolve(ctx.cwd, arg)).split('\\').join('/');
  const areas = area ? [area] : ctx.areas.filter((a) => a.res.some((r) => r.test(rel)));
  const touches = (f) => (area ? area.res.some((r) => r.test(f)) : f === rel);
  const holders = areas.flatMap((a) => activeClaims(ctx, a.name).map((c) => {
    const s = sessionById(ctx, c.session_id);
    return { area: a.name, mode: a.mode, session: s?.name, thread: s?.thread, branch: branchById(ctx, c.branch_id)?.branch || null,
      since: c.taken_at, granted: !!c.granted_by, note: c.note };
  }));
  const branches = openBranches(ctx).filter((b) => branchFiles(ctx.cwd, ctx.defRef, b.branch).some(touches))
    .map((b) => ({ branch: b.branch, pr: b.pr, session: sessionById(ctx, b.session_id)?.name }));
  const lines = [`${arg}${area ? ` (area, ${area.mode})` : areas.length ? ` (in ${areas.map((a) => a.name).join(', ')})` : ' (in no area)'}`];
  lines.push('Holders:');
  if (!holders.length) lines.push('  none');
  for (const h of holders) lines.push(`  ${h.area}: ${h.session}${h.granted ? ' (granted)' : ''}  branch ${h.branch || 'none'}  since ${shortTime(h.since)}  thread ${h.thread || 'none'}${h.note ? `  note ${h.note}` : ''}`);
  lines.push('Open branches that change it:');
  if (!branches.length) lines.push('  none');
  for (const b of branches) lines.push(`  ${b.branch}  ${b.session}  PR ${b.pr ? `#${b.pr}` : 'none'}`);
  return { text: lines.join('\n'), data: { target: arg, areas: areas.map((a) => a.name), holders, branches } };
}
